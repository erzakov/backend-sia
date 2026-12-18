-- Gelombang 2: akun COA tersendiri untuk jurnal siklus Pendapatan.
-- Sebelumnya adapter Pendapatan memakai 1102 (Persediaan Bahan Baku) sebagai
-- Piutang Usaha, 5101 (Biaya TKL) sebagai HPP, dan 1105 sebagai Persediaan
-- Barang Jadi kedua. Transaksi baru memakai 1106, 5105, dan 1104.
-- Tidak ada akun yang dihapus; 1105 tetap ada untuk jurnal lama.
-- Jurnal lama tidak dipindahkan akunnya di sini karena buku_besar menyimpan
-- saldo berjalan per akun; koreksi historis perlu keputusan terpisah.

insert into public.akun (akun_kode, akun_nama, grup_akun_id, saldo_normal)
select '1106', 'Piutang Usaha', g.grup_akun_id, 'Debit'
from public.grup_akun g
where g.grup_akun_kode = '1'
on conflict (akun_kode) do nothing;

insert into public.akun (akun_kode, akun_nama, grup_akun_id, saldo_normal)
select '5105', 'Beban Pokok Penjualan (HPP)', g.grup_akun_id, 'Debit'
from public.grup_akun g
where g.grup_akun_kode = '5'
on conflict (akun_kode) do nothing;
