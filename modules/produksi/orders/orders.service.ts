import * as repository from "./orders.repository";
import * as batchesRepository from "../batches/batches.repository";
import { createOrderSchema, updateOrderSchema } from "./orders.schema";
import { generateMpsCode } from "./orders.utils";

type MaterialNeed = { bahanId: number; nama: string; required: number; available: number };

/** Kebutuhan bahan order = jumlah_kebutuhan per unit (BOM) × target order. */
function materialNeeds(order: Record<string, unknown>): MaterialNeed[] {
  const rel = <T,>(v: unknown): T | null => (Array.isArray(v) ? (v[0] as T) ?? null : (v as T) ?? null);
  const plan = rel<Record<string, unknown>>(order.rencana_produksi);
  const bom = rel<Record<string, unknown>>(plan?.bom);
  const details = Array.isArray(bom?.detail_bom) ? (bom!.detail_bom as Record<string, unknown>[]) : [];
  const target = Number(order.target_quantity ?? plan?.target_produksi ?? 0);
  const needs = new Map<number, MaterialNeed>();
  for (const detail of details) {
    const bahan = rel<Record<string, unknown>>(detail.bahan);
    const bahanId = Number(bahan?.bahan_id);
    if (!Number.isSafeInteger(bahanId)) continue;
    const required = Number(detail.jumlah_kebutuhan ?? 0) * target;
    const current = needs.get(bahanId);
    needs.set(bahanId, {
      bahanId,
      nama: String(bahan?.nama_bahan ?? `Bahan #${bahanId}`),
      required: (current?.required ?? 0) + required,
      available: Number(bahan?.stok_saat_ini ?? 0),
    });
  }
  return [...needs.values()].filter((n) => n.required > 0);
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Potong stok bahan baku sesuai BOM setelah order dirilis. Dipanggil sekali per
 * order: rilis hanya bisa terjadi satu kali (RPC mengunci order berstatus
 * "Siap dirilis"), dan pemanggilan ulang keluar lewat jalur batch yang sudah ada.
 */
async function deductMaterialsForRelease(needs: MaterialNeed[]) {
  for (const need of needs) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await repository.findMaterialStock(need.bahanId);
      if (current === null) break;
      const next = round2(Math.max(0, current - need.required));
      if (await repository.deductMaterialStock(need.bahanId, current, next)) break;
      if (attempt === 2) {
        throw new Error(`Stok ${need.nama} berubah bersamaan; periksa stok bahan sebelum melanjutkan.`);
      }
    }
  }
}

export async function getAllOrders() {
  return repository.findAll();
}

export async function getOrderById(id: string) {
  const data = await repository.findById(id);
  if (!data) throw new Error("Production order tidak ditemukan");
  return data;
}

export async function createOrder(input: unknown) {
  const validated = createOrderSchema.parse(input);
  const rencana = await repository.findRencanaById(validated.id_rencana);
  if (!rencana) throw new Error("Rencana produksi tidak ditemukan");

  // Order tanpa tanggal sebelumnya ditampilkan memakai periode rencana (mis. "Nov 2026")
  // walau dibuat Desember. Isi tanggal order dengan hari ini (WIB) bila kosong.
  const tanggalOrder =
    validated.tanggal_order ||
    new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(new Date());

  return repository.create({
    ...validated,
    tanggal_order: tanggalOrder,
    mps_code:
      validated.mps_code ??
      generateMpsCode(rencana.periode, validated.id_order),
  });
}

export async function updateOrder(id: string, input: unknown) {
  const validated = updateOrderSchema.parse(input);
  const existing = await repository.findById(id);
  if (!existing) throw new Error("Production order tidak ditemukan");
  return repository.update(id, validated);
}

export async function deleteOrder(id: string) {
  const existing = await repository.findById(id);
  if (!existing) throw new Error("Production order tidak ditemukan");
  return repository.remove(id);
}

// Workflow actions
export async function reviewMaterials(id: string, planningNote: string) {
  const existing = await repository.findById(id);
  if (!existing) throw new Error("Production order tidak ditemukan");
  if (existing.status_order !== "Kekurangan bahan") {
    throw new Error("Order tidak dalam status kekurangan bahan");
  }
  return repository.update(id, {
    status_order: "Menunggu bahan (FPBB)",
    planning_note: planningNote,
  });
}

export async function confirmMaterials(id: string, planningNote: string) {
  const existing = await repository.findById(id);
  if (!existing) throw new Error("Production order tidak ditemukan");
  if (existing.status_order !== "Menunggu bahan (FPBB)") {
    throw new Error("Order belum berada pada tahap konfirmasi bahan");
  }
  return repository.update(id, {
    status_order: "Siap dirilis",
    planning_note:
      planningNote.trim() ||
      "PPIC mengonfirmasi bahan tersedia dan dapat diserahkan ke produksi.",
  });
}

export async function releaseOrder(id: string) {
  const existing = await repository.findById(id);
  if (!existing) throw new Error("Production order tidak ditemukan");

  // Hindari membuat batch ganda saat pengguna mengulang request.
const existingBatches = await batchesRepository.findByOrder(id);
  const existingBatch = existingBatches[0];

  if (existingBatch?.kode_batch) {
    if (
      existing.status_order !== "Dirilis ke produksi" ||
      existing.linked_batch_number !== existingBatch.kode_batch
    ) {
      await repository.update(id, {
        status_order: "Dirilis ke produksi",
        linked_batch_number: existingBatch.kode_batch,
        planning_note: `Order telah dirilis ke produksi dengan nomor batch ${existingBatch.kode_batch}.`,
      });
    }
    return repository.findById(id);
  }

  if (existing.status_order !== "Siap dirilis") {
    throw new Error("Order belum siap dirilis");
  }

  // Bahan baku harus cukup sebelum dirilis; stok tidak boleh menjadi negatif.
  const needs = materialNeeds(existing as Record<string, unknown>);
  const shortages = needs.filter((n) => n.available < n.required);
  if (shortages.length > 0) {
    throw new Error(
      `Stok bahan tidak cukup untuk dirilis: ${shortages
        .map((n) => `${n.nama} butuh ${round2(n.required)}, tersedia ${round2(n.available)}`)
        .join("; ")}`,
    );
  }

  // RPC database membuat batch secara atomik.
  const rpcResult = await repository.releaseAtomically(id);
const [createdBatch] = await batchesRepository.findByOrder(id);
  const refreshedOrder = await repository.findById(id);
  const rpcRow = Array.isArray(rpcResult) ? rpcResult[0] : rpcResult;
  const rpcRecord =
    rpcRow && typeof rpcRow === "object"
      ? (rpcRow as Record<string, unknown>)
      : {};

  const batchNumber =
    (typeof rpcRecord.linked_batch_number === "string" &&
      rpcRecord.linked_batch_number) ||
    (typeof rpcRecord.kode_batch === "string" && rpcRecord.kode_batch) ||
    createdBatch?.kode_batch ||
    refreshedOrder?.linked_batch_number;

  if (!batchNumber || !createdBatch) {
    throw new Error(
      "Rilis belum dapat dipastikan: record batch tidak ditemukan. Jangan ulangi rilis sebelum memeriksa batch_produksi.",
    );
  }

  await repository.update(id, {
    status_order: "Dirilis ke produksi",
    linked_batch_number: batchNumber,
    planning_note: `Order telah dirilis ke produksi dengan nomor batch ${batchNumber}.`,
  });

  await deductMaterialsForRelease(needs);

  return repository.findById(id);
}