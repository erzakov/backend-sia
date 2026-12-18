/**
 * Core Bridge #4: Inventory Bridge (`inventory.bridge.js`)
 * Mengelola cek stok tersedia (eksklusi qty_reserved & qty_held), reservasi SO,
 * verifikasi stok sisa SO terkonfirmasi (`verifyDispatchableStock`),
 * pencatatan Stock_Movement keluar (`OUT`) & deduksi stok saat DO dibuat beserta
 * rincian item yang kurang (`409 INSUFFICIENT_STOCK`) & rollback atomik,
 * serta penerimaan/karantina retur penjualan.
 */

import {
  conflictError,
  serviceUnavailableError,
  unprocessableError,
} from "../lib/errors.js";
import { getSupabaseAdmin } from "../infra/supabase-admin.js";

export const RETURN_ITEM_CLASSIFICATIONS = Object.freeze({
  GOOD_RESELLABLE: "GOOD_RESELLABLE",
  DAMAGED: "DAMAGED",
  EXPIRED: "EXPIRED",
  SCRAP: "SCRAP",
});

const DEFAULT_STUB_PRODUCTS = [
  {
    productId: 1,
    sku: "PRD-FC1L",
    productName: "Ultra Milk Full Cream 1L",
    packSpec: "12 × 1L Aseptik",
    unit: "karton",
    unitCostMinor: 5400000, // HPP Rp54.000,00 / karton
    sellingPriceMinor: 14400000, // Harga Jual Rp144.000,00 / karton
    qtyOnHand: 500,
    qtyReserved: 0,
    qtyHeld: 0,
  },
  {
    productId: 2,
    sku: "PRD-COK250",
    productName: "Ultra Milk Cokelat 250ml",
    packSpec: "24 × 250ml Aseptik",
    unit: "karton",
    unitCostMinor: 4850000, // HPP Rp48.500,00 / karton
    sellingPriceMinor: 9600000, // Harga Jual Rp96.000,00 / karton
    qtyOnHand: 450,
    qtyReserved: 0,
    qtyHeld: 0,
  },
  {
    productId: 3,
    sku: "PRD-TK300",
    productName: "Teh Kotak Jasmine 300ml",
    packSpec: "24 × 300ml Aseptik",
    unit: "karton",
    unitCostMinor: 3600000, // HPP Rp36.000,00 / karton
    sellingPriceMinor: 7200000, // Harga Jual Rp72.000,00 / karton
    qtyOnHand: 600,
    qtyReserved: 0,
    qtyHeld: 0,
  },
  {
    productId: 4,
    sku: "PRD-KI250",
    productName: "Sari Kacang Ijo 250ml",
    packSpec: "24 × 250ml Aseptik",
    unit: "karton",
    unitCostMinor: 3950000, // HPP Rp39.500,00 / karton
    sellingPriceMinor: 8400000, // Harga Jual Rp84.000,00 / karton
    qtyOnHand: 400,
    qtyReserved: 10,
    qtyHeld: 5,
  },
];

export const REVENUE_WAREHOUSES = Object.freeze([
  Object.freeze({
    warehouseId: "WH-CMH",
    warehouseCode: "WH-CMH",
    warehouseName: "Gudang Jadi Cimahi",
    region: "Jawa Barat",
  }),
  Object.freeze({
    warehouseId: "WH-BDG",
    warehouseCode: "WH-BDG",
    warehouseName: "Gudang Distribusi Bandung",
    region: "Jawa Barat",
  }),
  Object.freeze({
    warehouseId: "WH-SMG",
    warehouseCode: "WH-SMG",
    warehouseName: "Gudang Distribusi Semarang",
    region: "Jawa Tengah",
  }),
]);

const STUB_CATALOG_VERSION = "ultrajaya-v3";

function isStubMode() {
  return process.env.REVENUE_USE_CORE_STUBS === "true";
}

function assertStubModeConnected() {
  if (usesDatabaseInventory()) return;
  if (!isStubMode()) {
    throw serviceUnavailableError(
      "Inventory bridge Core belum disambungkan (aktifkan REVENUE_USE_CORE_STUBS=\"true\" saat mode isolasi).",
      "CORE_INVENTORY_BRIDGE_NOT_CONNECTED",
    );
  }
}

/**
 * @returns {Map<string, {
 *   productId: number,
 *   sku: string,
 *   productName: string,
 *   packSpec: string,
 *   unit: string,
 *   unitCostMinor: number,
 *   sellingPriceMinor: number,
 *   qtyOnHand: number,
 *   qtyReserved: number,
 *   qtyHeld: number
 * }>}
 */
function getInventoryStubStore() {
  if (
    !globalThis.__revenueInventoryStubStore ||
    globalThis.__revenueInventoryStubVersion !== STUB_CATALOG_VERSION
  ) {
    const initialMap = new Map();
    for (const item of DEFAULT_STUB_PRODUCTS) {
      initialMap.set(String(item.productId), { ...item });
    }
    globalThis.__revenueInventoryStubStore = initialMap;
    globalThis.__revenueInventoryStubVersion = STUB_CATALOG_VERSION;
  }
  return globalThis.__revenueInventoryStubStore;
}

/**
 * Sumber stok barang jadi. Default `database`: stok dihitung langsung dari tabel
 * Produksi & Pendapatan sehingga kedua siklus memakai angka yang sama dan tidak
 * hilang ketika instance serverless berganti. `memory` hanya untuk skrip/tes isolasi.
 */
function usesDatabaseInventory() {
  return process.env.REVENUE_INVENTORY_SOURCE !== "memory";
}

const QC_RELEASED_STATUS = "Dirilis QC";
const RESERVING_SO_STATUSES = ["CONFIRMED", "PARTIALLY_DELIVERED"];

async function selectAll(table, columns, apply) {
  const supabase = getSupabaseAdmin();
  let query = supabase.from(table).select(columns);
  if (apply) query = apply(query);
  const { data, error } = await query;
  if (error) {
    throw serviceUnavailableError(
      `Gagal membaca stok dari tabel ${table}: ${error.message}`,
      "INVENTORY_READ_FAILED",
    );
  }
  return data ?? [];
}

/**
 * Membangun saldo stok per produk dari database:
 * - qtyOnHand  = batch Dirilis QC yang sudah dikonfirmasi simpan di gudang
 *                (`penyimpanan_gudang.jumlah_tersimpan`) dikurangi barang yang sudah dikirim
 *                (`delivery_details` pada DO yang tidak dibatalkan).
 * - qtyReserved = sisa kuantitas SO berstatus CONFIRMED/PARTIALLY_DELIVERED yang belum dikirim.
 * @returns {Promise<Map<string, any>>}
 */
const VERIFIED_HPP_STATUS = "Terverifikasi Audit";

/**
 * HPP per karton (minor units) terbaru yang sudah diverifikasi controller, per produk.
 * Diambil dari perhitungan_hpp batch Produksi; produk tanpa HPP terverifikasi tidak
 * dimasukkan sehingga pemanggil memakai HPP katalog sebagai cadangan.
 * @returns {Promise<Map<number, number>>}
 */
export async function loadActualHppByProduct() {
  if (!usesDatabaseInventory()) return new Map();
  const [hppRows, approvalRows, batchRows, orderRows, planRows, bomRows] = await Promise.all([
    selectAll("perhitungan_hpp", "id_hpp, id_batch, hpp_per_unit"),
    selectAll("otorisasi_akuntansi", "id_hpp, status_persetujuan", (q) =>
      q.eq("status_persetujuan", VERIFIED_HPP_STATUS),
    ),
    selectAll("batch_produksi", "id_batch, id_order"),
    selectAll("production_order", "id_order, id_rencana"),
    selectAll("rencana_produksi", "id_rencana, id_bom"),
    selectAll("bom", "id_bom, id_products"),
  ]);
  const verifiedHppIds = new Set(approvalRows.map((r) => Number(r.id_hpp)));
  const productByBom = new Map(bomRows.map((r) => [String(r.id_bom), Number(r.id_products)]));
  const bomByPlan = new Map(planRows.map((r) => [String(r.id_rencana), String(r.id_bom)]));
  const planByOrder = new Map(orderRows.map((r) => [String(r.id_order), String(r.id_rencana)]));
  const orderByBatch = new Map(batchRows.map((r) => [Number(r.id_batch), String(r.id_order)]));

  /** @type {Map<number, { idHpp: number, minor: number }>} */
  const latest = new Map();
  for (const row of hppRows) {
    const idHpp = Number(row.id_hpp);
    if (!verifiedHppIds.has(idHpp)) continue;
    const perUnit = Number(row.hpp_per_unit);
    if (!Number.isFinite(perUnit) || perUnit <= 0) continue;
    const productId = productByBom.get(
      String(bomByPlan.get(String(planByOrder.get(String(orderByBatch.get(Number(row.id_batch))))))),
    );
    if (productId === undefined || Number.isNaN(productId)) continue;
    const current = latest.get(productId);
    if (!current || idHpp > current.idHpp) {
      latest.set(productId, { idHpp, minor: Math.round(perUnit * 100) });
    }
  }
  return new Map([...latest].map(([productId, v]) => [productId, v.minor]));
}

async function loadDatabaseInventoryStore() {
  const [
    storageRows,
    batchRows,
    orderRows,
    planRows,
    bomRows,
    deliveryOrderRows,
    deliveryDetailRows,
    reservingOrderRows,
  ] = await Promise.all([
    selectAll("penyimpanan_gudang", "id_batch, jumlah_tersimpan"),
    selectAll("batch_produksi", "id_batch, id_order, status_mutu"),
    selectAll("production_order", "id_order, id_rencana"),
    selectAll("rencana_produksi", "id_rencana, id_bom"),
    selectAll("bom", "id_bom, id_products"),
    selectAll("delivery_orders", "do_id, so_id, delivery_status", (q) =>
      q.neq("delivery_status", "CANCELLED"),
    ),
    selectAll("delivery_details", "do_id, product_id, qty_shipped"),
    selectAll("sales_orders", "so_id", (q) =>
      q.in("order_status", RESERVING_SO_STATUSES),
    ),
  ]);

  const reservingSoIds = reservingOrderRows.map((row) => Number(row.so_id));
  const reservingDetailRows =
    reservingSoIds.length > 0
      ? await selectAll("sales_order_details", "so_id, product_id, quantity", (q) =>
          q.in("so_id", reservingSoIds),
        )
      : [];

  const productByBom = new Map(bomRows.map((r) => [String(r.id_bom), Number(r.id_products)]));
  const bomByPlan = new Map(planRows.map((r) => [String(r.id_rencana), String(r.id_bom)]));
  const planByOrder = new Map(orderRows.map((r) => [String(r.id_order), String(r.id_rencana)]));
  const batchById = new Map(batchRows.map((r) => [Number(r.id_batch), r]));

  const actualHpp = await loadActualHppByProduct();
  const store = new Map();
  for (const item of DEFAULT_STUB_PRODUCTS) {
    store.set(String(item.productId), {
      ...item,
      unitCostMinor: actualHpp.get(Number(item.productId)) ?? item.unitCostMinor,
      qtyOnHand: 0,
      qtyReserved: 0,
      qtyHeld: 0,
    });
  }

  for (const row of storageRows) {
    const batch = batchById.get(Number(row.id_batch));
    if (!batch || batch.status_mutu !== QC_RELEASED_STATUS) continue;
    const productId = productByBom.get(
      String(bomByPlan.get(String(planByOrder.get(String(batch.id_order))))),
    );
    const record = store.get(String(productId));
    if (record) record.qtyOnHand += Number(row.jumlah_tersimpan ?? 0);
  }

  const activeDoIds = new Map(
    deliveryOrderRows.map((r) => [Number(r.do_id), Number(r.so_id)]),
  );
  /** @type {Map<string, number>} key `${soId}:${productId}` */
  const shippedBySoProduct = new Map();
  for (const row of deliveryDetailRows) {
    const soId = activeDoIds.get(Number(row.do_id));
    if (soId === undefined) continue;
    const qty = Number(row.qty_shipped ?? 0);
    const record = store.get(String(row.product_id));
    if (record) record.qtyOnHand -= qty;
    const key = `${soId}:${Number(row.product_id)}`;
    shippedBySoProduct.set(key, (shippedBySoProduct.get(key) ?? 0) + qty);
  }

  for (const row of reservingDetailRows) {
    const key = `${Number(row.so_id)}:${Number(row.product_id)}`;
    const remaining = Math.max(
      0,
      Number(row.quantity ?? 0) - (shippedBySoProduct.get(key) ?? 0),
    );
    const record = store.get(String(row.product_id));
    if (record) record.qtyReserved += remaining;
  }

  for (const record of store.values()) {
    record.qtyOnHand = Math.max(0, record.qtyOnHand);
  }
  return store;
}

/**
 * Store yang dipakai operasi stok: snapshot database (default) atau store memori (mode isolasi).
 * Mutasi pada snapshot database tidak disimpan; saldo selalu dihitung ulang dari transaksi.
 */
async function loadInventoryStore() {
  if (usesDatabaseInventory()) return loadDatabaseInventoryStore();
  return getInventoryStubStore();
}

function toProductListItem(item) {
  return {
    productId: item.productId,
    sku: item.sku,
    productName: item.productName,
    packSpec: item.packSpec,
    unit: item.unit,
    hppMinor: item.unitCostMinor,
    unitCostMinor: item.unitCostMinor,
    sellingPriceMinor: item.sellingPriceMinor,
    unitPriceMinor: item.sellingPriceMinor,
    qtyOnHand: item.qtyOnHand,
    qtyReserved: item.qtyReserved,
    qtyHeld: item.qtyHeld,
    qtyAvailable: Math.max(0, item.qtyOnHand - item.qtyReserved - item.qtyHeld),
  };
}

/**
 * Mengembalikan daftar produk katalog Siklus Pendapatan beserta satuan, HPP, harga jual, dan stok tersedia.
 */
export async function listRevenueProducts() {
  const store = await loadInventoryStore();
  return Array.from(store.values()).map(toProductListItem);
}

/**
 * Mengambil satu produk katalog berdasarkan `productId`.
 * @param {number | string} productId
 */
export function getRevenueProductById(productId) {
  const store = getInventoryStubStore();
  const record = store.get(String(productId));
  if (!record) return null;
  return {
    ...record,
    hppMinor: record.unitCostMinor,
    unitPriceMinor: record.sellingPriceMinor,
    qtyAvailable: Math.max(
      0,
      record.qtyOnHand - record.qtyReserved - record.qtyHeld,
    ),
  };
}

/**
 * Mengembalikan daftar master gudang pengiriman Siklus Pendapatan.
 */
export function listRevenueWarehouses() {
  return [...REVENUE_WAREHOUSES];
}

/**
 * @returns {{
 *   nextMovementId: number,
 *   movements: Map<number, Record<string, any>>
 * }}
 */
function getStockMovementsStubState() {
  if (!globalThis.__revenueStockMovementsStubState) {
    globalThis.__revenueStockMovementsStubState = {
      nextMovementId: 1,
      movements: new Map(),
    };
  }
  return globalThis.__revenueStockMovementsStubState;
}

function computeAvailableQty(record) {
  return Math.max(0, record.qtyOnHand - record.qtyReserved - record.qtyHeld);
}

/**
 * Menghitung stok gudang layak kirim untuk suatu SO terkonfirmasi yang sudah
 * memegang porsi reservasi hingga sebesar `remainingSoQty` (agar reservasi milik SO
 * tersebut tidak dikurangkan terhadap dirinya sendiri).
 */
function computeDispatchableQtyForOrder(record, remainingSoQty) {
  const ownReserved = Math.min(
    record.qtyReserved,
    Math.max(0, Number(remainingSoQty ?? 0)),
  );
  const otherReserved = Math.max(0, record.qtyReserved - ownReserved);
  return Math.max(0, record.qtyOnHand - record.qtyHeld - otherReserved);
}

/**
 * Mengecek ketersediaan stok bebas untuk daftar item SO baru [{ productId, quantity }].
 * Rumus kanonik: qtyAvailable = qtyOnHand - qtyReserved - qtyHeld.
 * @param {Array<{ productId: number | string, quantity: number }>} items
 */
export async function checkStockAvailability(items) {
  assertStubModeConnected();
  const store = await loadInventoryStore();

  return items.map(({ productId, quantity }) => {
    const key = String(productId);
    const record = store.get(key);
    const requestedQty = Number(quantity);

    if (!record) {
      return {
        productId: Number(productId),
        exists: false,
        qtySystem: 0,
        qtyReserved: 0,
        qtyHeld: 0,
        qtyAvailable: 0,
        requestedQty,
        availabilityResult: "OUT_OF_STOCK",
      };
    }

    const qtyAvailable = computeAvailableQty(record);
    /** @type {"AVAILABLE" | "PARTIAL" | "OUT_OF_STOCK"} */
    let availabilityResult = "OUT_OF_STOCK";
    if (qtyAvailable >= requestedQty && requestedQty > 0) {
      availabilityResult = "AVAILABLE";
    } else if (qtyAvailable > 0) {
      availabilityResult = "PARTIAL";
    }

    return {
      productId: record.productId,
      sku: record.sku,
      exists: true,
      qtySystem: record.qtyOnHand,
      qtyReserved: record.qtyReserved,
      qtyHeld: record.qtyHeld,
      qtyAvailable,
      requestedQty,
      availabilityResult,
    };
  });
}

/**
 * Memverifikasi ketersediaan stok siap kirim untuk sisa item pada SO berstatus
 * `CONFIRMED` atau `PARTIALLY_DELIVERED` (`POST /api/revenue/sales-orders/[id]/verify-stock`).
 *
 * @param {Array<{
 *   salesOrderItemId: number,
 *   productId: number,
 *   orderedQty: number,
 *   alreadyShippedQty: number,
 *   remainingQty: number
 * }>} items
 */
export async function verifyDispatchableStock(items) {
  assertStubModeConnected();
  const store = await loadInventoryStore();

  return items.map((item) => {
    const record = store.get(String(item.productId));
    const qtySystem = record ? record.qtyOnHand : 0;
    const qtyHeld = record ? record.qtyHeld : 0;
    const availableStock = record
      ? computeDispatchableQtyForOrder(record, item.remainingQty)
      : 0;

    const isSufficient =
      item.remainingQty <= 0 ? true : availableStock >= item.remainingQty;
    const shortageQty =
      item.remainingQty <= 0
        ? 0
        : Math.max(0, item.remainingQty - availableStock);

    /** @type {"AVAILABLE" | "PARTIAL" | "OUT_OF_STOCK"} */
    let availabilityResult = "OUT_OF_STOCK";
    if (isSufficient) {
      availabilityResult = "AVAILABLE";
    } else if (availableStock > 0) {
      availabilityResult = "PARTIAL";
    }

    return {
      salesOrderItemId: item.salesOrderItemId,
      productId: item.productId,
      sku: record?.sku ?? null,
      productName: record?.productName ?? null,
      orderedQty: item.orderedQty,
      alreadyShippedQty: item.alreadyShippedQty,
      remainingQty: item.remainingQty,
      availableStock,
      qtySystem,
      qtyHeld,
      isSufficient,
      shortageQty,
      availabilityResult,
    };
  });
}

/**
 * Melakukan reservasi stok secara atomik untuk Sales Order.
 */
export async function reserveStock({ soId, items }) {
  assertStubModeConnected();
  const store = await loadInventoryStore();

  for (const line of items) {
    const record = store.get(String(line.productId));
    if (!record) {
      throw unprocessableError(
        `Produk #${line.productId} tidak ditemukan di katalog inventori.`,
        "PRODUCT_NOT_FOUND",
      );
    }
    const available = computeAvailableQty(record);
    if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0) {
      throw unprocessableError(
        `Kuantitas reservasi produk #${line.productId} harus bilangan bulat positif.`,
        "INVALID_RESERVATION_QTY",
      );
    }
    if (available < line.quantity) {
      throw unprocessableError(
        `Stok tersedia produk #${line.productId} tidak mencukupi untuk SO #${soId} (tersedia: ${available}, diminta: ${line.quantity}).`,
        "INSUFFICIENT_STOCK",
      );
    }
  }

  return items.map((line) => {
    const record = /** @type {any} */ (store.get(String(line.productId)));
    record.qtyReserved += line.quantity;
    return {
      productId: record.productId,
      reservedQty: line.quantity,
      qtyAvailableAfter: computeAvailableQty(record),
    };
  });
}

/**
 * Melepaskan reservasi stok saat Sales Order dibatalkan.
 */
export async function releaseStockReservation({ items }) {
  assertStubModeConnected();
  const store = await loadInventoryStore();

  return items.map((line) => {
    const record = store.get(String(line.productId));
    if (!record) {
      throw unprocessableError(
        `Produk #${line.productId} tidak ditemukan saat pelepasan reservasi.`,
        "PRODUCT_NOT_FOUND",
      );
    }
    record.qtyReserved = Math.max(0, record.qtyReserved - line.quantity);
    return {
      productId: record.productId,
      qtyReservedAfter: record.qtyReserved,
      qtyAvailableAfter: computeAvailableQty(record),
    };
  });
}

/**
 * Mengurangi stok fisik (`qtyOnHand`) & reservasi (`qtyReserved`), serta mencatat `Stock_Movement` keluar (`OUT`)
 * secara atomik ketika Delivery Order diterbitkan.
 * Melempar `409 INSUFFICIENT_STOCK` lengkap dengan rincian seluruh item yang kurang apabila stok tidak mencukupi.
 *
 * @param {{
 *   doId?: number | string | null,
 *   doNumber?: string | null,
 *   soId: number | string,
 *   warehouseId?: number | string | null,
 *   items: Array<{ productId: number | string, qtyShipped: number, remainingSoQty?: number }>,
 *   actor: { userId: string }
 * }} params
 */
export async function deductStockOnDispatch({
  doId = null,
  doNumber = null,
  soId,
  warehouseId = null,
  items,
  actor,
}) {
  assertStubModeConnected();
  const store = await loadInventoryStore();
  const movementState = getStockMovementsStubState();

  // Fase 1: Kumpulkan seluruh item yang stoknya kurang sebelum melakukan mutasi apa pun
  const shortages = [];
  for (const line of items) {
    const record = store.get(String(line.productId));
    const availableStock = record
      ? computeDispatchableQtyForOrder(
          record,
          line.remainingSoQty ?? line.qtyShipped,
        )
      : 0;

    if (!record || availableStock < line.qtyShipped) {
      shortages.push({
        productId: Number(line.productId),
        sku: record?.sku ?? null,
        requestedQty: line.qtyShipped,
        availableStock,
        shortageQty: line.qtyShipped - availableStock,
      });
    }
  }

  if (shortages.length > 0) {
    const summaryText = shortages
      .map(
        (s) =>
          `produk #${s.productId}${s.sku ? ` (${s.sku})` : ""} [diminta: ${s.requestedQty}, tersedia: ${s.availableStock}, kurang: ${s.shortageQty}]`,
      )
      .join("; ");

    throw conflictError(
      `Stok gudang tidak mencukupi untuk pengiriman: ${summaryText}.`,
      "INSUFFICIENT_STOCK",
      {
        items: shortages.map(
          (s) =>
            `Produk #${s.productId}${s.sku ? ` (${s.sku})` : ""}: diminta ${s.requestedQty}, tersedia ${s.availableStock}, kurang ${s.shortageQty}.`,
        ),
      },
    );
  }

  // Fase 2: Deduksi stok & catat Stock_Movement bertipe OUT secara atomik
  const nowIso = new Date().toISOString();
  return items.map((line) => {
    const record = /** @type {any} */ (store.get(String(line.productId)));
    const qtyOnHandBefore = record.qtyOnHand;
    const qtyReservedBefore = record.qtyReserved;

    record.qtyOnHand -= line.qtyShipped;
    record.qtyReserved = Math.max(0, record.qtyReserved - line.qtyShipped);

    const movementId = movementState.nextMovementId++;
    const movementCode = `SM-OUT-${String(movementId).padStart(6, "0")}`;

    const movementRecord = {
      movementId,
      movementCode,
      movementType: "OUT",
      referenceType: "DELIVERY_ORDER",
      doId: doId !== null && doId !== undefined ? Number(doId) : null,
      doNumber: doNumber ?? null,
      soId: Number(soId),
      warehouseId: warehouseId !== null && warehouseId !== undefined ? String(warehouseId) : null,
      productId: record.productId,
      sku: record.sku,
      quantity: line.qtyShipped,
      qtyShipped: line.qtyShipped,
      unitCostMinor: record.unitCostMinor,
      qtyOnHandBefore,
      qtyOnHandAfter: record.qtyOnHand,
      qtyReservedBefore,
      qtyReservedAfter: record.qtyReserved,
      qtyAvailableAfter: computeAvailableQty(record),
      createdByUserId: actor?.userId ?? null,
      createdAt: nowIso,
    };

    movementState.movements.set(movementId, movementRecord);
    return structuredClone(movementRecord);
  });
}

/**
 * Mengikat `doId`, `doNumber`, dan opsional `persistedMovementIds` dari DB ke entri `Stock_Movement`.
 * @param {number[]} localMovementIds
 * @param {{ doId: number | string, doNumber: string }} doRef
 */
export async function bindStockMovementsToDeliveryOrder(
  localMovementIds,
  { doId, doNumber },
) {
  assertStubModeConnected();
  const movementState = getStockMovementsStubState();
  const resolvedDoId = Number(doId);
  const updated = [];

  for (const id of localMovementIds ?? []) {
    const rec = movementState.movements.get(Number(id));
    if (rec) {
      rec.doId = resolvedDoId;
      rec.doNumber = String(doNumber);
      updated.push(structuredClone(rec));
    }
  }

  return updated;
}

/**
 * Membatalkan (rollback penuh) deduksi stok & menghapus entri `Stock_Movement`
 * apabila transaksi database pembuatan DO mengalami kegagalan.
 * @param {number[]} movementIds
 */
export async function rollbackStockDispatch(movementIds) {
  if (!usesDatabaseInventory() && !isStubMode()) return;
  const store = getInventoryStubStore();
  const movementState = getStockMovementsStubState();

  for (const id of movementIds ?? []) {
    const mov = movementState.movements.get(Number(id));
    if (!mov) continue;

    const record = usesDatabaseInventory()
      ? null
      : store.get(String(mov.productId));
    if (record) {
      record.qtyOnHand += mov.quantity;
      record.qtyReserved = mov.qtyReservedBefore;
    }

    movementState.movements.delete(Number(id));
  }
}

/**
 * Mengambil peta daftar `Stock_Movement` berdasarkan kumpulan `doId` secara batch (O(1)).
 * @param {Array<number | string>} doIds
 * @returns {Promise<Map<string, Array<Record<string, any>>>>}
 */
export async function listStockMovementsByDoIds(doIds) {
  assertStubModeConnected();
  const targetSet = new Set((doIds ?? []).map((id) => String(id)));
  /** @type {Map<string, Array<Record<string, any>>>>} */
  const grouped = new Map();
  if (targetSet.size === 0) return grouped;

  const movementState = getStockMovementsStubState();
  for (const mov of movementState.movements.values()) {
    if (mov.doId === null || mov.doId === undefined) continue;
    const key = String(mov.doId);
    if (!targetSet.has(key)) continue;
    const bucket = grouped.get(key) ?? [];
    bucket.push(structuredClone(mov));
    grouped.set(key, bucket);
  }

  return grouped;
}

/**
 * Memproses hasil inspeksi QC retur penjualan.
 */
export async function quarantineOrRestockReturn({ items }) {
  assertStubModeConnected();
  const store = await loadInventoryStore();

  for (const line of items) {
    if (!RETURN_ITEM_CLASSIFICATIONS[line.itemClassification]) {
      throw unprocessableError(
        `Klasifikasi item retur "${line.itemClassification}" tidak dikenali.`,
        "INVALID_ITEM_CLASSIFICATION",
      );
    }
    if (!store.has(String(line.productId))) {
      throw unprocessableError(
        `Produk #${line.productId} tidak ditemukan saat pemrosesan retur.`,
        "PRODUCT_NOT_FOUND",
      );
    }
  }

  return items.map((line) => {
    const record = /** @type {any} */ (store.get(String(line.productId)));
    record.qtyOnHand += line.quantity;

    const quarantined =
      line.itemClassification !== RETURN_ITEM_CLASSIFICATIONS.GOOD_RESELLABLE;
    if (quarantined) {
      record.qtyHeld += line.quantity;
    }

    return {
      productId: record.productId,
      quantity: line.quantity,
      itemClassification: line.itemClassification,
      quarantined,
      qtyOnHandAfter: record.qtyOnHand,
      qtyHeldAfter: record.qtyHeld,
      qtyAvailableAfter: computeAvailableQty(record),
    };
  });
}

/**
 * Helper khusus pengujian saat mode isolasi untuk mengisi/mereset stok stub.
 */
export function seedStubInventory(products) {
  if (!isStubMode()) return;
  const store = getInventoryStubStore();
  store.clear();
  for (const p of products) {
    store.set(String(p.productId), {
      productId: Number(p.productId),
      sku: p.sku ?? `PRD-${p.productId}`,
      productName: p.productName ?? `Produk #${p.productId}`,
      unitCostMinor: p.unitCostMinor ?? 0,
      qtyOnHand: p.qtyOnHand,
      qtyReserved: p.qtyReserved ?? 0,
      qtyHeld: p.qtyHeld ?? 0,
    });
  }
}
