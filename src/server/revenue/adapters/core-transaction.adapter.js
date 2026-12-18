/**
 * Adapter Terisolasi Sinkronisasi Core `transaksi` & Perpajakan (`perhitungan_pajak`)
 *
 * Memenuhi kontrak integrasi antar-siklus:
 * - `REVENUE_CORE_SYNC_MODE="dry-run"` (default): membangun & mengembalikan payload terstruktur
 *   siap petakan ke `transaksi` (`siklus = 'pendapatan'`) dan `perhitungan_pajak` (`PPN_KELUARAN`),
 *   sekaligus mem-posting preview jurnal GL seimbang ke `journal.bridge.js` saat stub mode aktif.
 * - `REVENUE_CORE_SYNC_MODE="disabled"`: melewati sinkronisasi secara eksplisit.
 * - `REVENUE_CORE_SYNC_MODE="active"`: mencoba menulis ke tabel `transaksi` & `perhitungan_pajak`
 *   secara non-blocking (tidak menggagalkan penerbitan Invoice jika tabel Core belum di-merge).
 * - `REVENUE_CORE_SYNC_MODE="strict"`: mode blocking penuh saat integrasi final.
 */

import { randomUUID } from "node:crypto";
import {
  getRevenueProductById,
  loadActualHppByProduct,
} from "../core-bridge/inventory.bridge.js";
import { postJournal } from "../core-bridge/journal.bridge.js";
import {
  fromMinorBigIntToSafeInt,
  minorToNumericString,
  toMinorBigInt,
} from "../core-bridge/money.bridge.js";
import { getSupabaseAdmin } from "../infra/supabase-admin.js";
import { getJakartaToday } from "../lib/dates.js";
import { mapDatabaseError } from "../lib/errors.js";
import { getSalesOrderMetaOverlay } from "../modules/sales-orders/sales-orders.repository.js";

const VALID_SYNC_MODES = new Set(["dry-run", "disabled", "active", "strict"]);

export function resolveCoreSyncMode() {
  const raw = (process.env.REVENUE_CORE_SYNC_MODE ?? "dry-run")
    .trim()
    .toLowerCase();
  return VALID_SYNC_MODES.has(raw) ? raw : "dry-run";
}

function isMissingCoreTableError(err) {
  if (!err) return false;
  const code = String(err.code ?? "");
  const msg = String(err.message ?? "").toLowerCase();
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    msg.includes("relation") ||
    msg.includes("schema cache") ||
    msg.includes("could not find the table")
  );
}

/**
 * Menghitung total HPP (dalam IDR minor units) untuk kumpulan item produk berdasarkan katalog Ultra Jaya.
 * @param {Array<{ productId: number | string, quantity: number }>} items
 * @param {Map<number, number>} [actualHppByProduct] HPP per karton (minor) dari Produksi
 * @returns {number}
 */
async function loadActualHppByProductSafe() {
  try {
    return await loadActualHppByProduct();
  } catch (err) {
    console.warn("[revenue] HPP aktual Produksi tidak terbaca, memakai katalog:", err);
    return new Map();
  }
}

export function computeItemsHppMinor(items, actualHppByProduct = new Map()) {
  if (!Array.isArray(items) || items.length === 0) return 0;
  let totalBig = 0n;
  for (const item of items) {
    const product = getRevenueProductById(item.productId);
    // HPP aktual terverifikasi dari Produksi; katalog hanya cadangan.
    const unitCostBig = toMinorBigInt(
      actualHppByProduct.get(Number(item.productId)) ?? product?.unitCostMinor ?? 0,
      "unitCostMinor",
    );
    const qtyBig = BigInt(Math.max(0, Math.trunc(Number(item.quantity ?? 0))));
    totalBig += unitCostBig * qtyBig;
  }
  return fromMinorBigIntToSafeInt(totalBig, "hppTotalMinor");
}

const REVENUE_ACCOUNT_SPECS = Object.freeze({
  KAS: {
    kode: "1101",
    nama: "Kas dan Bank",
    saldoNormal: "Debit",
    keywords: ["kas dan bank", "kas & bank", "kas besar", "kas"],
  },
  // Kode akun mengikuti COA tunggal di public.akun. 1102 adalah Persediaan Bahan
  // Baku dan 5101 Biaya TKL, jadi Piutang Usaha dan HPP memakai kode sendiri.
  PIUTANG_USAHA: {
    kode: "1106",
    grupKode: "1",
    nama: "Piutang Usaha",
    saldoNormal: "Debit",
    keywords: ["piutang usaha", "piutang dagang"],
  },
  PERSEDIAAN_BARANG_JADI: {
    // Sama dengan siklus Produksi; 1105 hanya tersisa untuk jurnal lama.
    kode: "1104",
    grupKode: "1",
    nama: "Persediaan Barang Jadi",
    saldoNormal: "Debit",
    keywords: ["persediaan barang jadi", "persediaan produk jadi"],
  },
  PPN_KELUARAN: {
    kode: "2105",
    nama: "PPN Keluaran",
    saldoNormal: "Kredit",
    keywords: ["ppn keluaran", "utang ppn"],
  },
  PENDAPATAN_PENJUALAN: {
    kode: "4101",
    nama: "Pendapatan Penjualan",
    saldoNormal: "Kredit",
    keywords: ["pendapatan penjualan", "penjualan bersih", "penjualan"],
  },
  BEBAN_POKOK_PENJUALAN: {
    kode: "5105",
    grupKode: "5",
    nama: "Beban Pokok Penjualan (HPP)",
    saldoNormal: "Debit",
    keywords: [
      "beban pokok penjualan",
      "harga pokok penjualan",
      "hpp penjualan",
    ],
  },
});

async function ensureDefaultGrupAkunId(supabase) {
  const { data: groups, error } = await supabase
    .from("grup_akun")
    .select("grup_akun_id")
    .order("grup_akun_id", { ascending: true })
    .limit(1);

  if (!error && groups && groups.length > 0) {
    return Number(groups[0].grup_akun_id);
  }

  const { data: created, error: createErr } = await supabase
    .from("grup_akun")
    .insert({
      grup_akun_kode: "GRP-REV",
      grup_akun_nama: "Akun Siklus Pendapatan",
    })
    .select("grup_akun_id")
    .single();

  if (createErr) throw createErr;
  return Number(created.grup_akun_id);
}

/**
 * Mencari atau membuat akun COA standar yang dibutuhkan Jurnal Siklus Pendapatan di `public.akun`.
 */
async function resolveOrEnsureRevenueAccounts(supabase) {
  const { data: existingRows, error } = await supabase
    .from("akun")
    .select("akun_id, akun_kode, akun_nama, grup_akun_id, saldo_normal")
    .order("akun_id", { ascending: true });

  if (error) throw error;
  const rows = existingRows ?? [];

  let fallbackGroupId = rows[0]?.grup_akun_id
    ? Number(rows[0].grup_akun_id)
    : null;

  /** @type {Record<string, number>} */
  const resolved = {};

  for (const [key, spec] of Object.entries(REVENUE_ACCOUNT_SPECS)) {
    const byCode = rows.find(
      (r) => String(r.akun_kode ?? "").trim() === spec.kode,
    );
    const byName =
      byCode ??
      rows.find((r) => {
        const lower = String(r.akun_nama ?? "").trim().toLowerCase();
        return spec.keywords.some(
          (kw) => lower === kw || (kw.length > 3 && lower.includes(kw)),
        );
      });

    if (byName) {
      resolved[key] = Number(byName.akun_id);
      continue;
    }

    if (fallbackGroupId === null) {
      fallbackGroupId = await ensureDefaultGrupAkunId(supabase);
    }

    let grupAkunId = fallbackGroupId;
    if (spec.grupKode) {
      const { data: grup } = await supabase
        .from("grup_akun")
        .select("grup_akun_id")
        .eq("grup_akun_kode", spec.grupKode)
        .maybeSingle();
      if (grup?.grup_akun_id) grupAkunId = Number(grup.grup_akun_id);
    }

    const { data: inserted, error: insertErr } = await supabase
      .from("akun")
      .insert({
        akun_kode: spec.kode,
        akun_nama: spec.nama,
        grup_akun_id: grupAkunId,
        saldo_normal: spec.saldoNormal,
      })
      .select("akun_id, akun_kode, akun_nama, grup_akun_id, saldo_normal")
      .single();

    if (insertErr) {
      const { data: retryRow } = await supabase
        .from("akun")
        .select("akun_id")
        .eq("akun_kode", spec.kode)
        .maybeSingle();
      if (retryRow) {
        resolved[key] = Number(retryRow.akun_id);
        continue;
      }
      throw insertErr;
    }

    rows.push(inserted);
    resolved[key] = Number(inserted.akun_id);
  }

  return resolved;
}

async function resolveAppUserIdForJournal(supabase, actor) {
  if (
    actor?.appUserId &&
    Number.isSafeInteger(Number(actor.appUserId)) &&
    Number(actor.appUserId) > 0
  ) {
    return Number(actor.appUserId);
  }

  if (actor?.userId) {
    const { data: userRow } = await supabase
      .from("users")
      .select("id_user")
      .eq("auth_user_id", actor.userId)
      .maybeSingle();
    if (userRow?.id_user) {
      return Number(userRow.id_user);
    }
  }

  const { data: firstActive } = await supabase
    .from("users")
    .select("id_user")
    .eq("is_active", true)
    .order("id_user", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (firstActive?.id_user) {
    return Number(firstActive.id_user);
  }

  const { data: anyUser } = await supabase
    .from("users")
    .select("id_user")
    .order("id_user", { ascending: true })
    .limit(1)
    .maybeSingle();

  return anyUser?.id_user ? Number(anyUser.id_user) : 1;
}

/**
 * Menulis jurnal pendapatan (`siklus = 'pendapatan'`) ke `public.jurnal` & `public.jurnal_detail`
 * (dengan konversi dari IDR minor units / 100 ke nilai Rupiah penuh) lalu memposting ke `buku_besar`.
 */
async function persistRevenueJournalToCoreDb({
  tanggalJurnal,
  deskripsi,
  jenisSumber,
  sumberId = null,
  actor = null,
  linesMinor,
}) {
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return null;
  }

  const validLines = linesMinor.filter(
    (l) => (l.debitMinor ?? 0) > 0 || (l.creditMinor ?? 0) > 0,
  );
  if (validLines.length < 2) return null;

  const supabase = getSupabaseAdmin();

  if (sumberId !== null && sumberId !== undefined) {
    const { data: existing } = await supabase
      .from("jurnal")
      .select("jurnal_id")
      .eq("siklus", "pendapatan")
      .eq("jenis_sumber", jenisSumber)
      .eq("sumber_id", Number(sumberId))
      .limit(1)
      .maybeSingle();

    if (existing?.jurnal_id) {
      return Number(existing.jurnal_id);
    }
  }

  const [accounts, actorAppUserId] = await Promise.all([
    resolveOrEnsureRevenueAccounts(supabase),
    resolveAppUserIdForJournal(supabase, actor),
  ]);

  const detailsPayload = validLines.map((line) => ({
    akun_id: accounts[line.accountKey],
    debit: minorToNumericString(line.debitMinor ?? 0, "debit"),
    kredit: minorToNumericString(line.creditMinor ?? 0, "kredit"),
  }));

  let jurnalId = null;
  const rpcCreate = await supabase.rpc("create_jurnal_atomic", {
    p_siklus: "pendapatan",
    p_tanggal_jurnal: tanggalJurnal,
    p_deskripsi: deskripsi,
    p_jenis_sumber: jenisSumber,
    p_sumber_id: sumberId !== null ? Number(sumberId) : null,
    p_dibuat_oleh: actorAppUserId,
    p_details: detailsPayload,
  });

  if (!rpcCreate.error && rpcCreate.data) {
    jurnalId = Number(rpcCreate.data);
  } else {
    const compactDate = String(tanggalJurnal).replaceAll("-", "");
    const suffix = randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase();
    const { data: header, error: headerErr } = await supabase
      .from("jurnal")
      .insert({
        no_jurnal: `JRN-${compactDate}-${suffix}`,
        tanggal_jurnal: tanggalJurnal,
        deskripsi,
        jenis_sumber: jenisSumber,
        sumber_id: sumberId !== null ? Number(sumberId) : null,
        status: "Draft",
        siklus: "pendapatan",
        dibuat_oleh: actorAppUserId,
      })
      .select("jurnal_id")
      .single();

    if (headerErr) throw headerErr;
    jurnalId = Number(header.jurnal_id);

    const { error: detailErr } = await supabase.from("jurnal_detail").insert(
      detailsPayload.map((d) => ({
        jurnal_id: jurnalId,
        akun_id: d.akun_id,
        debit: d.debit,
        kredit: d.kredit,
      })),
    );
    if (detailErr) throw detailErr;
  }

  if (jurnalId) {
    await supabase.rpc("post_jurnal_atomic", {
      p_jurnal_id: jurnalId,
      p_siklus: "pendapatan",
      p_actor_id: actorAppUserId,
    });
  }

  return jurnalId;
}

/**
 * Memastikan minimal tersedia 2 contoh data jurnal pendapatan (1 Penjualan Kredit & 1 Penjualan Tunai)
 * di `public.jurnal` & `public.jurnal_detail` agar langsung terlihat saat halaman Laporan dibuka.
 */
export async function ensureRevenueSeedJournals() {
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return;
  }

  const supabase = getSupabaseAdmin();
  const { data: existingRows, error } = await supabase
    .from("jurnal")
    .select("jurnal_id, jenis_sumber")
    .eq("siklus", "pendapatan")
    .in("jenis_sumber", ["PENJUALAN_KREDIT", "PENJUALAN_TUNAI"]);

  if (error) return;

  const sources = new Set((existingRows ?? []).map((r) => r.jenis_sumber));
  const today = getJakartaToday();

  // Contoh 1: Penjualan Kredit — 100 karton Ultra Milk Full Cream 1L @ Rp144.000 (HPP Rp54.000/karton)
  if (!sources.has("PENJUALAN_KREDIT")) {
    await persistRevenueJournalToCoreDb({
      tanggalJurnal: today,
      deskripsi:
        "Penjualan Kredit INV-SEED-001 — 100 karton Ultra Milk Full Cream 1L @ Rp144.000 (Accrual Basis & HPP)",
      jenisSumber: "PENJUALAN_KREDIT",
      sumberId: null,
      linesMinor: [
        {
          accountKey: "PIUTANG_USAHA",
          debitMinor: 1440000000, // Rp14.400.000
          creditMinor: 0,
        },
        {
          accountKey: "PENDAPATAN_PENJUALAN",
          debitMinor: 0,
          creditMinor: 1440000000, // Rp14.400.000
        },
        {
          accountKey: "BEBAN_POKOK_PENJUALAN",
          debitMinor: 540000000, // Rp5.400.000 (100 × Rp54.000)
          creditMinor: 0,
        },
        {
          accountKey: "PERSEDIAAN_BARANG_JADI",
          debitMinor: 0,
          creditMinor: 540000000, // Rp5.400.000
        },
      ],
    });
  }

  // Contoh 2: Penjualan Tunai — 50 karton Ultra Milk Cokelat 250ml @ Rp96.000 (HPP Rp48.500/karton)
  if (!sources.has("PENJUALAN_TUNAI")) {
    await persistRevenueJournalToCoreDb({
      tanggalJurnal: today,
      deskripsi:
        "Penjualan Tunai SO-TUNAI-001 — 50 karton Ultra Milk Cokelat 250ml @ Rp96.000 (Accrual Basis & HPP)",
      jenisSumber: "PENJUALAN_TUNAI",
      sumberId: null,
      linesMinor: [
        {
          accountKey: "KAS",
          debitMinor: 480000000, // Rp4.800.000
          creditMinor: 0,
        },
        {
          accountKey: "PENDAPATAN_PENJUALAN",
          debitMinor: 0,
          creditMinor: 480000000, // Rp4.800.000
        },
        {
          accountKey: "BEBAN_POKOK_PENJUALAN",
          debitMinor: 242500000, // Rp2.425.000 (50 × Rp48.500)
          creditMinor: 0,
        },
        {
          accountKey: "PERSEDIAAN_BARANG_JADI",
          debitMinor: 0,
          creditMinor: 242500000, // Rp2.425.000
        },
      ],
    });
  }
}

/**
 * Mencatat Jurnal Penjualan Tunai (Accrual Basis Perpetual):
 * (1) Dr Kas / Cr Pendapatan Penjualan sebesar Harga Jual
 * (2) Dr Beban Pokok Penjualan (HPP) / Cr Persediaan Barang Jadi sebesar HPP
 */
export async function syncCashSaleOrderToCoreJournal(soDto, context = {}) {
  const mode = resolveCoreSyncMode();
  if (mode === "disabled" || !soDto || (soDto.totalAmount ?? 0) <= 0) {
    return null;
  }

  const hppMinor = computeItemsHppMinor(soDto.items ?? [], await loadActualHppByProductSafe());
  const linesMinor = [
    {
      accountKey: "KAS",
      debitMinor: soDto.totalAmount,
      creditMinor: 0,
    },
    {
      accountKey: "PENDAPATAN_PENJUALAN",
      debitMinor: 0,
      creditMinor: soDto.totalAmount,
    },
    ...(hppMinor > 0
      ? [
          {
            accountKey: "BEBAN_POKOK_PENJUALAN",
            debitMinor: hppMinor,
            creditMinor: 0,
          },
          {
            accountKey: "PERSEDIAAN_BARANG_JADI",
            debitMinor: 0,
            creditMinor: hppMinor,
          },
        ]
      : []),
  ];

  try {
    return await persistRevenueJournalToCoreDb({
      tanggalJurnal: soDto.soDate ?? getJakartaToday(),
      deskripsi: `Penjualan Tunai ${soDto.soNumber} (${soDto.customerName ?? "Pelanggan"})`,
      jenisSumber: "PENJUALAN_TUNAI",
      sumberId: soDto.soId,
      actor: context.actor ?? null,
      linesMinor,
    });
  } catch (err) {
    console.warn(
      "[revenue-journal-sync] Gagal mencatat jurnal penjualan tunai:",
      err?.message ?? err,
    );
    return null;
  }
}

/**
 * Membangun payload kanonik untuk tabel `transaksi` dan `perhitungan_pajak` tanpa floating-point.
 * @param {Record<string, any>} invoiceDto
 */
export function buildCoreTransactionAndTaxPayload(invoiceDto, actualHppByProduct = new Map()) {
  const dppKomersialMinor = invoiceDto.dppKomersial ?? invoiceDto.dpp;
  const dppNilaiLainMinor =
    invoiceDto.dppNilaiLain ?? Math.round((dppKomersialMinor * 11) / 12);

  const transaksiPayload = {
    siklus: "pendapatan",
    jenis_transaksi: "CUSTOMER_INVOICE",
    referensi_eksternal_id: String(invoiceDto.id),
    nomor_dokumen: invoiceDto.invoiceNumber,
    tanggal_transaksi: invoiceDto.invoiceDate,
    jatuh_tempo: invoiceDto.dueDate,
    customer_id: invoiceDto.customerId,
    customer_name: invoiceDto.customerName,
    sales_order_id: invoiceDto.salesOrderId,
    delivery_order_ids: invoiceDto.deliveryOrderIds,
    mata_uang: "IDR",
    subtotal_minor: invoiceDto.subtotal,
    diskon_minor: invoiceDto.discountTotal,
    dpp_minor: dppKomersialMinor,
    dpp_nilai_lain_minor: dppNilaiLainMinor,
    ppn_minor: invoiceDto.taxAmount,
    total_minor: invoiceDto.grandTotal,
    subtotal_numeric: minorToNumericString(invoiceDto.subtotal, "subtotal"),
    diskon_numeric: minorToNumericString(
      invoiceDto.discountTotal,
      "discountTotal",
    ),
    dpp_numeric: minorToNumericString(dppKomersialMinor, "dpp"),
    dpp_nilai_lain_numeric: minorToNumericString(
      dppNilaiLainMinor,
      "dppNilaiLain",
    ),
    ppn_numeric: minorToNumericString(invoiceDto.taxAmount, "taxAmount"),
    total_numeric: minorToNumericString(invoiceDto.grandTotal, "grandTotal"),
    status_pembayaran: "UNPAID",
    created_by: invoiceDto.createdByUserId,
  };

  const perhitunganPajakPayload = {
    siklus: "pendapatan",
    id_invoice: invoiceDto.invoiceId ?? invoiceDto.id,
    id_jenis_pajak: 1,
    id_tarif: invoiceDto.idTarifPpn ?? 1,
    jenis_pajak: "PPN_KELUARAN",
    referensi_dokumen: invoiceDto.invoiceNumber,
    efaktur_number: invoiceDto.efakturNumber ?? null,
    tanggal_pajak: invoiceDto.invoiceDate,
    tarif_bps: invoiceDto.taxRateBps,
    tarif_persen: invoiceDto.taxRate,
    dpp_komersial_minor: dppKomersialMinor,
    dpp_minor: dppNilaiLainMinor,
    nilai_pajak_minor: invoiceDto.taxAmount,
    dpp_komersial_numeric: minorToNumericString(dppKomersialMinor, "dpp"),
    dpp_numeric: minorToNumericString(dppNilaiLainMinor, "dppNilaiLain"),
    nilai_pajak_numeric: minorToNumericString(
      invoiceDto.taxAmount,
      "taxAmount",
    ),
  };

  const hppMinor = computeItemsHppMinor(invoiceDto.items ?? [], actualHppByProduct);
  const journalLines = [
    {
      accountCode: "1106-PIUTANG-USAHA",
      description: `Piutang Usaha ${invoiceDto.invoiceNumber}`,
      debitMinor: invoiceDto.grandTotal,
      creditMinor: 0,
    },
    ...(invoiceDto.dpp > 0
      ? [
          {
            accountCode: "4101-PENDAPATAN-PENJUALAN",
            description: `Pendapatan Penjualan Bersih ${invoiceDto.invoiceNumber}`,
            debitMinor: 0,
            creditMinor: invoiceDto.dpp,
          },
        ]
      : []),
    ...(invoiceDto.taxAmount > 0
      ? [
          {
            accountCode: "2105-PPN-KELUARAN",
            description: `PPN Keluaran ${invoiceDto.invoiceNumber}`,
            debitMinor: 0,
            creditMinor: invoiceDto.taxAmount,
          },
        ]
      : []),
    ...(hppMinor > 0
      ? [
          {
            accountCode: "5105-BEBAN-POKOK-PENJUALAN",
            description: `Beban Pokok Penjualan (HPP) ${invoiceDto.invoiceNumber}`,
            debitMinor: hppMinor,
            creditMinor: 0,
          },
          {
            accountCode: "1104-PERSEDIAAN-BARANG-JADI",
            description: `Persediaan Barang Jadi ${invoiceDto.invoiceNumber}`,
            debitMinor: 0,
            creditMinor: hppMinor,
          },
        ]
      : []),
  ];

  return {
    transaksi: transaksiPayload,
    perhitungan_pajak: perhitunganPajakPayload,
    glJournalPreview: journalLines,
  };
}

/**
 * Interface standar sinkronisasi Invoice ke modul Core `transaksi` & `perhitungan_pajak`.
 * @param {Record<string, any>} invoiceDto
 * @param {{
 *   actor?: { userId: string, role: string },
 *   idempotencyKey?: string | null
 * }} [context]
 */
export async function syncInvoiceToCoreTransaction(invoiceDto, context = {}) {
  const mode = resolveCoreSyncMode();

  if (mode === "disabled") {
    return {
      mode: "disabled",
      status: "DISABLED",
      synced: false,
      journalId: null,
      targetTables: ["transaksi", "perhitungan_pajak"],
      payload: null,
    };
  }

  const actualHppByProduct = await loadActualHppByProductSafe();
  const structuredPayload = buildCoreTransactionAndTaxPayload(invoiceDto, actualHppByProduct);

  // Posting jurnal GL double-entry ke journal.bridge.js bila mode stub aktif & nilai > 0
  let stubJournalId = null;
  if (
    process.env.REVENUE_USE_CORE_STUBS === "true" &&
    invoiceDto.grandTotal > 0 &&
    structuredPayload.glJournalPreview.length >= 2 &&
    context.actor
  ) {
    const posted = await postJournal({
      referenceType: "CUSTOMER_INVOICE",
      referenceId: invoiceDto.id,
      referenceNumber: invoiceDto.invoiceNumber,
      journalDate: invoiceDto.invoiceDate,
      description: `Penerbitan Faktur Penjualan ${invoiceDto.invoiceNumber}`,
      lines: structuredPayload.glJournalPreview,
      actor: context.actor,
      idempotencyKey: context.idempotencyKey ?? null,
    });
    stubJournalId = posted.journalId;
  }

  let coreJournalId = null;
  if (invoiceDto.grandTotal > 0) {
    try {
      const soId = invoiceDto.salesOrderId ?? invoiceDto.soId ?? null;
      let isCashSale = false;
      if (soId) {
        const overlay = getSalesOrderMetaOverlay(soId);
        if (overlay?.paymentMethod === "TUNAI") {
          isCashSale = true;
        } else if (
          process.env.NEXT_PUBLIC_SUPABASE_URL &&
          process.env.SUPABASE_SERVICE_ROLE_KEY
        ) {
          const supabase = getSupabaseAdmin();
          const { data: soRow } = await supabase
            .from("sales_orders")
            .select("*")
            .eq("so_id", String(soId))
            .maybeSingle();
          if (soRow?.payment_method === "TUNAI") {
            isCashSale = true;
          }
        }
      }

      const hppMinor = computeItemsHppMinor(invoiceDto.items ?? [], actualHppByProduct);
      const receivableOrCashKey = isCashSale ? "KAS" : "PIUTANG_USAHA";
      const jenisSumber = isCashSale ? "PENJUALAN_TUNAI" : "PENJUALAN_KREDIT";
      const sumberId = isCashSale
        ? Number(soId)
        : Number(invoiceDto.invoiceId ?? invoiceDto.id);

      coreJournalId = await persistRevenueJournalToCoreDb({
        tanggalJurnal: invoiceDto.invoiceDate ?? getJakartaToday(),
        deskripsi: `${isCashSale ? "Penjualan Tunai" : "Penjualan Kredit"} ${invoiceDto.invoiceNumber} (${invoiceDto.customerName ?? "Pelanggan"})`,
        jenisSumber,
        sumberId,
        actor: context.actor ?? null,
        linesMinor: [
          {
            accountKey: receivableOrCashKey,
            debitMinor: invoiceDto.grandTotal,
            creditMinor: 0,
          },
          ...(invoiceDto.dpp > 0
            ? [
                {
                  accountKey: "PENDAPATAN_PENJUALAN",
                  debitMinor: 0,
                  creditMinor: invoiceDto.dpp,
                },
              ]
            : []),
          ...(invoiceDto.taxAmount > 0
            ? [
                {
                  accountKey: "PPN_KELUARAN",
                  debitMinor: 0,
                  creditMinor: invoiceDto.taxAmount,
                },
              ]
            : []),
          ...(hppMinor > 0
            ? [
                {
                  accountKey: "BEBAN_POKOK_PENJUALAN",
                  debitMinor: hppMinor,
                  creditMinor: 0,
                },
                {
                  accountKey: "PERSEDIAAN_BARANG_JADI",
                  debitMinor: 0,
                  creditMinor: hppMinor,
                },
              ]
            : []),
        ],
      });
    } catch (err) {
      console.warn(
        "[revenue-journal-sync] Gagal mencatat jurnal faktur penjualan ke public.jurnal:",
        err?.message ?? err,
      );
    }
  }

  if (mode === "dry-run") {
    return {
      mode: "dry-run",
      status: "DRY_RUN",
      synced: Boolean(coreJournalId),
      journalId: coreJournalId ?? stubJournalId,
      targetTables: ["jurnal", "jurnal_detail", "transaksi", "perhitungan_pajak"],
      payload: structuredPayload,
    };
  }

  // Mode "active" (non-blocking) atau "strict" (blocking)
  try {
    const supabase = getSupabaseAdmin();
    const invoiceId = Number(structuredPayload.perhitungan_pajak.id_invoice);
    const deskripsiTrx = `Customer Invoice ${structuredPayload.transaksi.nomor_dokumen} (${structuredPayload.transaksi.customer_name ?? "-"})`;
    const keteranganPajak = `PPN Keluaran ${structuredPayload.perhitungan_pajak.referensi_dokumen} (Tarif ${structuredPayload.perhitungan_pajak.tarif_persen}%)`;

    // Utamakan RPC atomik rev_sync_invoice_tax_tx (transaksi + perhitungan_pajak dalam satu transaksi)
    const rpcRes = await supabase.rpc("rev_sync_invoice_tax_tx", {
      p_id_invoice: invoiceId,
      p_id_jenis_pajak: structuredPayload.perhitungan_pajak.id_jenis_pajak,
      p_id_tarif: structuredPayload.perhitungan_pajak.id_tarif,
      p_tanggal: structuredPayload.perhitungan_pajak.tanggal_pajak,
      p_deskripsi: deskripsiTrx,
      p_nilai_transaksi: structuredPayload.transaksi.total_numeric,
      p_dpp_komersial: structuredPayload.perhitungan_pajak.dpp_komersial_numeric,
      p_dpp_nilai_lain: structuredPayload.perhitungan_pajak.dpp_numeric,
      p_jumlah_pajak: structuredPayload.perhitungan_pajak.nilai_pajak_numeric,
      p_keterangan: keteranganPajak,
    });

    if (!rpcRes.error) {
      const rpcStatus = rpcRes.data?.status ?? "SYNCED";
      return {
        mode,
        status: rpcStatus,
        synced: true,
        journalId: stubJournalId,
        coreTransactionRecord: rpcRes.data ?? null,
        targetTables: ["transaksi", "perhitungan_pajak"],
        payload: structuredPayload,
      };
    }

    const isRpcMissing =
      String(rpcRes.error.code ?? "") === "PGRST202" ||
      String(rpcRes.error.message ?? "").toLowerCase().includes("rev_sync_invoice_tax_tx");
    if (!isRpcMissing) {
      throw rpcRes.error;
    }

    // Fallback idempoten bila RPC rev_sync_invoice_tax_tx belum diterapkan (pra-migration 018)
    const { data: existingTax, error: existingTaxErr } = await supabase
      .from("perhitungan_pajak")
      .select("id_perhitungan, id_transaksi, status_perhitungan")
      .eq("id_invoice", invoiceId)
      .eq("id_jenis_pajak", 1)
      .eq("status_perhitungan", "Calculated")
      .maybeSingle();

    if (existingTaxErr) throw existingTaxErr;
    if (existingTax) {
      return {
        mode,
        status: "ALREADY_SYNCED",
        synced: true,
        journalId: stubJournalId,
        coreTransactionRecord: existingTax,
        targetTables: ["transaksi", "perhitungan_pajak"],
        payload: structuredPayload,
      };
    }

    const { data: trxRow, error: trxErr } = await supabase
      .from("transaksi")
      .insert({
        siklus: structuredPayload.transaksi.siklus,
        jenis_transaksi: structuredPayload.transaksi.jenis_transaksi,
        tanggal_transaksi: structuredPayload.transaksi.tanggal_transaksi,
        deskripsi: deskripsiTrx,
        nilai_transaksi: structuredPayload.transaksi.total_numeric,
        status_transaksi: "Posted",
      })
      .select("*")
      .maybeSingle();

    if (trxErr) throw trxErr;

    const { error: taxErr } = await supabase.from("perhitungan_pajak").insert({
      id_transaksi: trxRow?.id_transaksi ?? null,
      id_invoice: invoiceId,
      id_jenis_pajak: structuredPayload.perhitungan_pajak.id_jenis_pajak,
      id_tarif: structuredPayload.perhitungan_pajak.id_tarif,
      dpp_komersial: structuredPayload.perhitungan_pajak.dpp_komersial_numeric,
      dasar_pengenaan_pajak: structuredPayload.perhitungan_pajak.dpp_numeric,
      jumlah_pajak: structuredPayload.perhitungan_pajak.nilai_pajak_numeric,
      tanggal_perhitungan: structuredPayload.perhitungan_pajak.tanggal_pajak,
      status_perhitungan: "Calculated",
      keterangan: keteranganPajak,
    });

    if (taxErr) throw taxErr;

    return {
      mode,
      status: "SYNCED",
      synced: true,
      journalId: stubJournalId,
      coreTransactionRecord: trxRow ?? null,
      targetTables: ["transaksi", "perhitungan_pajak"],
      payload: structuredPayload,
    };
  } catch (err) {
    if (mode !== "strict" && isMissingCoreTableError(err)) {
      return {
        mode,
        status: "DEFERRED_CORE_TABLE_NOT_MERGED",
        synced: false,
        journalId: stubJournalId,
        targetTables: ["transaksi", "perhitungan_pajak"],
        payload: structuredPayload,
      };
    }

    if (mode !== "strict") {
      console.warn(
        "[revenue-core-sync] Non-blocking sync warning:",
        err?.message ?? err,
      );
      return {
        mode,
        status: "FAILED_NON_BLOCKING",
        synced: false,
        reason: String(err?.message ?? "Core sync failed"),
        journalId: stubJournalId,
        targetTables: ["transaksi", "perhitungan_pajak"],
        payload: structuredPayload,
      };
    }

    throw mapDatabaseError(err);
  }
}

/**
 * Interface standar sinkronisasi Penerimaan Kas (`Cash Receipt`) ke jurnal GL (`journal.bridge.js`)
 * & lapisan Core `transaksi` (`siklus = 'pendapatan'`, non-blocking / `dry-run` default).
 *
 * @param {Record<string, any>} receiptDto
 * @param {{
 *   actor?: { userId: string, role: string },
 *   idempotencyKey?: string | null
 * }} [context]
 */
export async function syncCashReceiptToCoreTransaction(
  receiptDto,
  context = {},
) {
  const mode = resolveCoreSyncMode();

  if (mode === "disabled") {
    return {
      mode: "disabled",
      status: "DISABLED",
      synced: false,
      journalId: null,
      targetTables: ["transaksi"],
      payload: null,
    };
  }

  const totalNumeric = minorToNumericString(
    receiptDto.totalAmount,
    "totalAmount",
  );
  const journalLines = [
    {
      accountCode: "1101-KAS-BANK",
      description: `Penerimaan Kas/Bank ${receiptDto.receiptNumber}`,
      debitMinor: receiptDto.totalAmount,
      creditMinor: 0,
    },
    {
      accountCode: "1106-PIUTANG-USAHA",
      description: `Pelunasan Piutang Usaha ${receiptDto.receiptNumber}`,
      debitMinor: 0,
      creditMinor: receiptDto.totalAmount,
    },
  ];

  const structuredPayload = {
    transaksi: {
      siklus: "pendapatan",
      jenis_transaksi: "PENERIMAAN_KAS_PELANGGAN",
      nomor_dokumen: receiptDto.receiptNumber,
      tanggal_transaksi: receiptDto.receiptDate,
      customer_id: receiptDto.customerId,
      customer_name: receiptDto.customerName,
      total_minor: receiptDto.totalAmount,
      total_numeric: totalNumeric,
    },
    glJournalPreview: journalLines,
  };

  let stubJournalId = null;
  if (
    process.env.REVENUE_USE_CORE_STUBS === "true" &&
    receiptDto.totalAmount > 0 &&
    context.actor
  ) {
    const posted = await postJournal({
      referenceType: "CASH_RECEIPT",
      referenceId: receiptDto.id,
      referenceNumber: receiptDto.receiptNumber,
      journalDate: receiptDto.receiptDate,
      description: `Penerimaan Kas Pelanggan ${receiptDto.receiptNumber}`,
      lines: journalLines,
      actor: context.actor,
      idempotencyKey: context.idempotencyKey ?? null,
    });
    stubJournalId = posted.journalId;
  }

  let coreJournalId = null;
  if (receiptDto.totalAmount > 0) {
    try {
      coreJournalId = await persistRevenueJournalToCoreDb({
        tanggalJurnal: receiptDto.receiptDate ?? getJakartaToday(),
        deskripsi: `Penerimaan Kas / Pelunasan Piutang ${receiptDto.receiptNumber} (${receiptDto.customerName ?? "Pelanggan"})`,
        jenisSumber: "PENERIMAAN_KAS",
        sumberId: Number(receiptDto.receiptId ?? receiptDto.id),
        actor: context.actor ?? null,
        linesMinor: [
          {
            accountKey: "KAS",
            debitMinor: receiptDto.totalAmount,
            creditMinor: 0,
          },
          {
            accountKey: "PIUTANG_USAHA",
            debitMinor: 0,
            creditMinor: receiptDto.totalAmount,
          },
        ],
      });
    } catch (err) {
      console.warn(
        "[revenue-journal-sync] Gagal mencatat jurnal penerimaan kas ke public.jurnal:",
        err?.message ?? err,
      );
    }
  }

  if (mode === "dry-run") {
    return {
      mode: "dry-run",
      status: "DRY_RUN",
      synced: Boolean(coreJournalId),
      journalId: coreJournalId ?? stubJournalId,
      targetTables: ["jurnal", "jurnal_detail", "transaksi"],
      payload: structuredPayload,
    };
  }

  try {
    const supabase = getSupabaseAdmin();
    const { data: trxRow, error: trxErr } = await supabase
      .from("transaksi")
      .insert({
        siklus: structuredPayload.transaksi.siklus,
        jenis_transaksi: structuredPayload.transaksi.jenis_transaksi,
        nomor_dokumen: structuredPayload.transaksi.nomor_dokumen,
        tanggal_transaksi: structuredPayload.transaksi.tanggal_transaksi,
        total_nominal: structuredPayload.transaksi.total_numeric,
      })
      .select("*")
      .maybeSingle();

    if (trxErr) throw trxErr;

    return {
      mode,
      status: "SYNCED",
      synced: true,
      journalId: stubJournalId,
      coreTransactionRecord: trxRow ?? null,
      targetTables: ["transaksi"],
      payload: structuredPayload,
    };
  } catch (err) {
    if (mode !== "strict" && isMissingCoreTableError(err)) {
      return {
        mode,
        status: "DEFERRED_CORE_TABLE_NOT_MERGED",
        synced: false,
        journalId: stubJournalId,
        targetTables: ["transaksi"],
        payload: structuredPayload,
      };
    }

    if (mode !== "strict") {
      return {
        mode,
        status: "FAILED_NON_BLOCKING",
        synced: false,
        reason: String(err?.message ?? "Core sync failed"),
        journalId: stubJournalId,
        targetTables: ["transaksi"],
        payload: structuredPayload,
      };
    }

    throw mapDatabaseError(err);
  }
}
