// Label konsinyasi vendor yang aman dipakai di komponen client.

export const ALASAN_LABEL: Record<string, string> = {
  rusak: "Rusak",
  salah_part: "Salah part",
  kurang: "Kurang / tidak dikirim",
  lainnya: "Lainnya",
};

export const ALASAN_OPTIONS = Object.entries(ALASAN_LABEL).map(([value, label]) => ({ value, label }));

export type ReturStateLike = {
  qty_tidak_sesuai: number;
  qty_kirim_ulang: number;
  qty_ditutup: number;
  qty_outstanding: number;
  qty_diserahkan: number;
  qty_perlu_serah: number;
  tuntas: boolean;
};

/** Status retur satu item GR untuk ditampilkan (lihat computeReturState). */
export function returStatusLabel(r: ReturStateLike | null | undefined): {
  key: "selesai" | "serah" | "kirim_ulang" | "belum_serah";
  label: string;
  tone: string;
} {
  if (!r || r.tuntas)
    return { key: "selesai", label: "Selesai", tone: "bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300" };
  if (r.qty_outstanding > 0 && r.qty_perlu_serah > 0)
    return { key: "serah", label: "Menunggu diserahkan", tone: "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300" };
  if (r.qty_outstanding > 0)
    return { key: "kirim_ulang", label: "Menunggu kirim ulang", tone: "bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300" };
  return { key: "belum_serah", label: "Barang belum diserahkan", tone: "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300" };
}
