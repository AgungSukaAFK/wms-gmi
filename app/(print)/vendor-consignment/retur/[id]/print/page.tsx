"use client";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { ChevronLeft, Loader2, Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Content } from "@/components/content";
import { formatDateDocument } from "@/lib/utils";
import { ALASAN_LABEL } from "@/lib/vendor-consignment-labels";
import { getConsignmentReturDoc } from "@/services/vendor-consignment-actions";
import { useGoBack } from "@/hooks/use-go-back";

// Surat Retur Barang Konsinyasi: serah terima barang tidak sesuai (hasil GR)
// dari gudang GMI kembali ke supplier.
export default function ReturPrintPage() {
  const params = useParams<{ id: string }>();
  const goBack = useGoBack("/vendor-consignment/retur?tab=surat");
  const [loading, setLoading] = useState(true);
  const [rt, setRt] = useState<any>(null);

  useEffect(() => {
    getConsignmentReturDoc(Number(params.id)).then((res) => {
      setRt(res.data);
      setLoading(false);
      if (res.data) setTimeout(() => window.print(), 600);
    });
  }, [params.id]);

  if (loading)
    return (
      <div className="h-screen flex items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin" />
      </div>
    );
  if (!rt)
    return (
      <div className="p-8 text-center">
        <p>Surat Retur tidak ditemukan.</p>
      </div>
    );

  const items: any[] = rt.vendor_consignment_retur_items || [];
  const gi = (i: any) => (Array.isArray(i.vendor_consignment_gr_items) ? i.vendor_consignment_gr_items[0] : i.vendor_consignment_gr_items);
  const grOf = (i: any) => {
    const g = gi(i)?.vendor_consignment_gr;
    return Array.isArray(g) ? g[0] : g;
  };

  return (
    <Content>
      <div className="bg-white min-h-screen p-0 sm:p-8 text-black">
        <div className="fixed top-4 left-4 print:hidden flex gap-2">
          <Button variant="outline" size="sm" onClick={goBack}>
            <ChevronLeft className="h-4 w-4" /> Kembali
          </Button>
          <Button size="sm" onClick={() => window.print()}>
            <Printer className="h-4 w-4" /> Cetak Ulang
          </Button>
        </div>
        <div className="max-w-[210mm] mx-auto bg-white p-[12mm] text-[12px]">
          <div className="text-center">
            <h1 className="text-lg font-bold uppercase">Surat Retur Barang Konsinyasi</h1>
            <p className="font-semibold">PT. Garuda Mart Indonesia</p>
            <p className="mt-1">No. {rt.rt_kode}</p>
          </div>

          <div className="mt-5 grid grid-cols-2 gap-x-6 gap-y-1">
            <p>Tanggal: {formatDateDocument(rt.rt_tanggal)}</p>
            <p>Gudang: {rt.cabang?.nama_cabang || "-"}</p>
            <p>
              Supplier: {rt.vendors?.vendor_name || "-"} ({rt.vendors?.vendor_no || "-"})
            </p>
            {rt.no_referensi && <p>No. Resi / Referensi: {rt.no_referensi}</p>}
          </div>
          <p className="mt-3">
            Dengan ini GMI mengembalikan barang konsinyasi yang tidak sesuai saat penerimaan (GR) kepada supplier,
            dengan rincian:
          </p>

          <table className="w-full mt-3 border-collapse">
            <thead>
              <tr className="bg-gray-100">
                <th className="border border-black p-1.5 text-left w-8">No</th>
                <th className="border border-black p-1.5 text-left">GR / PR</th>
                <th className="border border-black p-1.5 text-left">Surat Jalan Asal</th>
                <th className="border border-black p-1.5 text-left">Part</th>
                <th className="border border-black p-1.5 text-right">Qty</th>
                <th className="border border-black p-1.5 text-left">Alasan</th>
              </tr>
            </thead>
            <tbody>
              {items.map((i, idx) => {
                const gr = grOf(i);
                const g = gi(i);
                const pr = Array.isArray(gr?.prs) ? gr.prs[0] : gr?.prs;
                return (
                  <tr key={i.id}>
                    <td className="border border-black p-1.5">{idx + 1}</td>
                    <td className="border border-black p-1.5">
                      {gr?.gr_kode}
                      <span className="block text-[10px]">
                        {pr?.pr_kode} · {gr?.gr_tanggal ? formatDateDocument(gr.gr_tanggal) : ""}
                      </span>
                    </td>
                    <td className="border border-black p-1.5">{gr?.no_surat_jalan}</td>
                    <td className="border border-black p-1.5">
                      {i.part_number}
                      <span className="block text-[10px]">{i.part_name}</span>
                    </td>
                    <td className="border border-black p-1.5 text-right font-bold">
                      {i.qty} {i.satuan}
                    </td>
                    <td className="border border-black p-1.5 text-[10px]">
                      {ALASAN_LABEL[g?.alasan_tidak_sesuai] || "-"}
                      {g?.catatan_komplain ? `: ${g.catatan_komplain}` : ""}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {rt.catatan && <p className="mt-3">Catatan: {rt.catatan}</p>}
          <p className="mt-3 text-[11px]">
            Supplier diminta mengirim ulang barang pengganti sesuai PR terkait. Kiriman ulang diterima lewat GR
            Konsinyasi dengan menyebut nomor GR asal.
          </p>

          <div className="mt-12 grid grid-cols-2 gap-10 text-center">
            <div>
              <p>Diserahkan oleh,</p>
              <div className="h-20" />
              <p className="border-t border-black pt-1 font-semibold">(..............................)</p>
              <p className="text-[11px]">Warehouse GMI</p>
            </div>
            <div>
              <p>Diterima oleh,</p>
              <div className="h-20" />
              <p className="border-t border-black pt-1 font-semibold">
                {rt.penerima || rt.vendors?.pic_name || rt.vendors?.contact_name || "(..............................)"}
              </p>
              <p className="text-[11px]">Supplier</p>
            </div>
          </div>
        </div>
      </div>
    </Content>
  );
}
