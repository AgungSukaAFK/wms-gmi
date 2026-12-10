"use client";

import React, { useEffect, useState } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { Loader2, Printer, ChevronLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Content } from "@/components/content";
import { formatDateDocument, formatDateTime } from "@/lib/utils";
import { canViewPOPrice, maskedPriceText } from "@/lib/po-price-access";
import {
  computePoTotalsFromRecord,
  formatItemTax,
  getPoTaxLines,
  itemTaxFromRow,
} from "@/lib/po-tax";
import { formatPoMoney, normalizePoCurrency } from "@/lib/po-currency";
import { useGoBack } from "@/hooks/use-go-back";
import { poSoRefs } from "@/lib/so-reguler";
import { getSessionUser } from "@/lib/supabase/session-user";

export default function POPrintPage() {
  const { id } = useParams();
  const goBack = useGoBack("/po");
  const searchParams = useSearchParams();
  const supabase = createClient();

  const [po, setPo] = useState<any>(null);
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [vendorLabel, setVendorLabel] = useState<string>("Semua Vendor");
  const [canViewPrice, setCanViewPrice] = useState(false);

  useEffect(() => {
    if (id) fetchData();
  }, [id, searchParams]);

  const fetchData = async () => {
    setLoading(true);

    const {
      data: { user },
    } = await getSessionUser(supabase);
    if (user) {
      const { data: profile } = await supabase
        .from("profiles")
        .select("id, roles:user_roles(roles(name,label))")
        .eq("id", user.id)
        .single();
      setCanViewPrice(canViewPOPrice(profile));
    } else {
      setCanViewPrice(false);
    }

    const vendorParam = searchParams.get("vendor_id");

    const { data: poData } = await supabase
      .from("pos")
      .select(
        `
        id, po_kode, po_tanggal, po_estimasi, po_status, po_keterangan,
        po_payment_term, po_pic, approvals,
        po_harga_termasuk_pajak, po_ppn_mode, po_ppn_rate, po_ppn_amount,
        po_diskon_mode, po_diskon_value, po_ongkir, po_pph_type, po_pph_mode,
        po_pph_rate, po_pph_amount, po_tax_mode, po_jenis, po_pr_referensi, so_id, so_reguler(id, so_kode), so_refs:po_items(so_reguler_items(so_reguler(id, so_kode))), po_currency, po_revision,
        cabang(nama_cabang),
        prs(pr_kode, cabang(nama_cabang))
      `,
      )
      .eq("id", id)
      .single();

    setPo(poData);

    let itemsQuery = supabase
      .from("po_items")
      .select(
        "id, part_number, part_name, satuan, qty, harga, qty_received, qty_cancelled, vendor_id, item_ppn_rate, item_pph_type, item_pph_rate, vendors(vendor_name)",
      )
      .eq("po_id", id)
      .order("created_at");

    if (vendorParam) {
      if (vendorParam === "null") {
        itemsQuery = itemsQuery.is("vendor_id", null);
      } else {
        const vendorId = Number(vendorParam);
        if (!Number.isNaN(vendorId)) {
          itemsQuery = itemsQuery.eq("vendor_id", vendorId);
        }
      }
    }

    const { data: itemsData } = await itemsQuery;
    const safeItems = itemsData || [];
    setItems(safeItems);

    const firstVendor = Array.isArray(safeItems[0]?.vendors)
      ? safeItems[0]?.vendors?.[0]
      : safeItems[0]?.vendors;

    if (safeItems.length > 0 && firstVendor?.vendor_name) {
      setVendorLabel(firstVendor.vendor_name);
    } else if (vendorParam === "null") {
      setVendorLabel("Vendor Belum Ditentukan");
    } else {
      setVendorLabel("Semua Vendor");
    }

    setLoading(false);

    if (poData) {
      setTimeout(() => {
        window.print();
      }, 800);
    }
  };

  if (loading) {
    return (
      <div className="h-screen w-full flex flex-col items-center justify-center gap-3">
        <Loader2 className="h-10 w-10 animate-spin text-slate-300" />
        <p className="text-sm font-bold text-slate-400 uppercase tracking-widest">
          Generating Document...
        </p>
      </div>
    );
  }

  if (!po) {
    return (
      <div className="p-20 text-center">
        <h1 className="text-2xl font-bold">Dokumen Tidak Ditemukan</h1>
        <Button onClick={goBack} className="mt-4">
          Kembali
        </Button>
      </div>
    );
  }

  const poTax = computePoTotalsFromRecord(po, items);
  const { ppnLines, pphLines } = getPoTaxLines(po, poTax);

  const formatCurrency = (value: number) =>
    formatPoMoney(value, po?.po_currency);

  return (
    <Content>
      <div className="bg-white min-h-screen p-0 sm:p-8 font-serif">
        <div className="fixed top-4 left-4 print:hidden flex gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={goBack}
            className="gap-2"
          >
            <ChevronLeft className="h-4 w-4" /> Kembali
          </Button>
          <Button
            size="sm"
            onClick={() => window.print()}
            className="gap-2 bg-blue-600 text-white"
          >
            <Printer className="h-4 w-4" /> Re-Print
          </Button>
        </div>

        <div className="max-w-[210mm] mx-auto bg-white p-[15mm] border-0 sm:border shadow-none sm:shadow-lg relative">
          <div className="flex justify-between items-start border-b-2 border-slate-900 pb-6 mb-8">
            <div className="space-y-1">
              <h1 className="text-3xl font-black tracking-tighter text-slate-900">
                WMS-GMI
              </h1>
              <p className="text-[10px] uppercase font-bold text-slate-500 tracking-widest">
                Warehouse Management System
              </p>
            </div>
            <div className="text-right">
              <h2 className="text-xl font-bold text-slate-900 uppercase">
                Purchase Order Form
              </h2>
              <p className="text-xs font-medium text-slate-500">
                No. Dokumen:{" "}
                <span className="font-bold text-slate-900">
                  {po.po_kode}
                  {Number(po.po_revision) > 0 && ` (Rev. ${po.po_revision})`}
                </span>
              </p>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-x-12 gap-y-6 mb-10 text-xs">
            <div className="space-y-3">
              <div className="flex border-b border-slate-100 pb-1.5">
                <span className="w-28 text-slate-500 font-bold uppercase text-[9px]">
                  PIC PO
                </span>
                <span className="font-bold text-slate-900">
                  : {po.po_pic || "-"}
                </span>
              </div>
              <div className="flex border-b border-slate-100 pb-1.5">
                <span className="w-28 text-slate-500 font-bold uppercase text-[9px]">
                  Cabang
                </span>
                <span className="font-bold text-slate-900">
                  : {po?.prs?.cabang?.nama_cabang || po?.cabang?.nama_cabang || "-"}
                </span>
              </div>
              <div className="flex border-b border-slate-100 pb-1.5">
                <span className="w-28 text-slate-500 font-bold uppercase text-[9px]">
                  Referensi PR
                </span>
                <span className="font-bold text-slate-900">
                  : {po?.po_jenis === "non_pr"
                    ? po?.po_pr_referensi || "-"
                    : po?.po_jenis === "campuran"
                    ? [
                        po?.prs?.pr_kode,
                        poSoRefs(po).length > 0
                          ? `SO ${poSoRefs(po).map((so) => so.so_kode).join(", ")}`
                          : null,
                        po?.po_pr_referensi ? `Non-PR: ${po.po_pr_referensi}` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ") || "Campuran"
                    : po?.po_jenis === "so"
                      ? `SO ${poSoRefs(po).map((so) => so.so_kode).join(", ") || "-"}`
                      : po?.prs?.pr_kode || "-"}
                </span>
              </div>
            </div>
            <div className="space-y-3">
              <div className="flex border-b border-slate-100 pb-1.5">
                <span className="w-28 text-slate-500 font-bold uppercase text-[9px]">
                  Tanggal PO
                </span>
                <span className="font-bold text-slate-900">
                  : {formatDateDocument(po.po_tanggal)}
                </span>
              </div>
              <div className="flex border-b border-slate-100 pb-1.5">
                <span className="w-28 text-slate-500 font-bold uppercase text-[9px]">
                  Estimasi Terima
                </span>
                <span className="font-bold text-slate-900">
                  : {formatDateDocument(po.po_estimasi)}
                </span>
              </div>
              <div className="flex border-b border-slate-100 pb-1.5">
                <span className="w-28 text-slate-500 font-bold uppercase text-[9px]">
                  Status
                </span>
                <span className="font-bold text-green-600 uppercase">
                  : {po.po_status}
                </span>
              </div>
            </div>
          </div>

          <div className="mb-4 bg-slate-50 p-3 border rounded-md">
            <p className="text-[9px] font-bold text-slate-500 uppercase tracking-widest mb-1">
              Vendor
            </p>
            <p className="text-xs font-bold text-slate-900">{vendorLabel}</p>
          </div>

          <div className="mb-4 bg-slate-50 p-3 border rounded-md">
            <p className="text-[9px] font-bold text-slate-500 uppercase tracking-widest mb-1">
              Syarat Pembayaran & Mata Uang
            </p>
            <p className="text-xs font-bold text-slate-900">
              {po.po_payment_term || "-"} · {normalizePoCurrency(po.po_currency)}
            </p>
          </div>

          {po.po_keterangan && (
            <div className="mb-10 bg-slate-50 p-3 border rounded-md">
              <p className="text-[9px] font-bold text-slate-500 uppercase tracking-widest mb-1">
                Keterangan
              </p>
              <p className="text-xs font-medium text-slate-800 whitespace-pre-wrap">
                {po.po_keterangan}
              </p>
            </div>
          )}

          <div className="mb-8">
            <table className="w-full border-collapse border border-slate-900 text-xs">
              <thead>
                <tr className="bg-slate-900 text-white font-bold uppercase text-[9px]">
                  <th className="border border-slate-900 p-2 text-center w-12">
                    No
                  </th>
                  <th className="border border-slate-900 p-2 text-left">
                    Deskripsi Barang / Part Number
                  </th>
                  <th className="border border-slate-900 p-2 text-right w-24">
                    Qty
                  </th>
                  <th className="border border-slate-900 p-2 text-center w-20">
                    Satuan
                  </th>
                  <th className="border border-slate-900 p-2 text-right w-28">
                    Harga
                  </th>
                  <th className="border border-slate-900 p-2 text-right w-32">
                    Subtotal
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((item, index) => {
                  const subtotal =
                    Number(item.qty || 0) * Number(item.harga || 0);
                  return (
                    <tr
                      key={item.id || index}
                      className="border-b border-slate-200"
                    >
                      <td className="border border-slate-900 p-2 text-center">
                        {index + 1}
                      </td>
                      <td className="border border-slate-900 p-2">
                        <div className="font-bold">{item.part_name}</div>
                        <div className="text-[10px] text-slate-500 font-mono mt-0.5">
                          {item.part_number}
                        </div>
                        {poTax.taxMode === "item" && (
                          <div className="text-[9px] text-slate-600 mt-0.5">
                            Pajak: {formatItemTax(itemTaxFromRow(item))}
                          </div>
                        )}
                        {Number(item.qty_cancelled) > 0 && (
                          <div className="text-[9px] font-bold text-red-700 mt-0.5 uppercase">
                            Dibatalkan {item.qty_cancelled} {item.satuan}
                            {Number(item.qty) > 0 ? " (sisa sudah diterima)" : ""}
                          </div>
                        )}
                      </td>
                      <td className="border border-slate-900 p-2 text-right font-bold">
                        {item.qty}
                      </td>
                      <td className="border border-slate-900 p-2 text-center uppercase font-medium">
                        {item.satuan}
                      </td>
                      <td className="border border-slate-900 p-2 text-right">
                        {maskedPriceText(
                          canViewPrice,
                          formatCurrency(Number(item.harga || 0)),
                        )}
                      </td>
                      <td className="border border-slate-900 p-2 text-right font-bold">
                        {maskedPriceText(
                          canViewPrice,
                          formatCurrency(subtotal),
                        )}
                      </td>
                    </tr>
                  );
                })}
                {items.length === 0 && (
                  <tr>
                    <td
                      className="border border-slate-900 p-4 text-center"
                      colSpan={6}
                    >
                      Tidak ada item
                    </td>
                  </tr>
                )}
              </tbody>
              <tfoot>
                <tr>
                  <td
                    className="border border-slate-900 p-2 text-right font-bold"
                    colSpan={5}
                  >
                    Subtotal
                  </td>
                  <td className="border border-slate-900 p-2 text-right font-bold">
                    {maskedPriceText(
                      canViewPrice,
                      formatCurrency(poTax.subtotal),
                    )}
                  </td>
                </tr>
                {poTax.diskonAmount > 0 && (
                  <tr>
                    <td
                      className="border border-slate-900 p-2 text-right font-bold"
                      colSpan={5}
                    >
                      Diskon
                      {po.po_diskon_mode === "percent"
                        ? ` (${po.po_diskon_value}%)`
                        : ""}
                    </td>
                    <td className="border border-slate-900 p-2 text-right font-bold">
                      -{" "}
                      {maskedPriceText(
                        canViewPrice,
                        formatCurrency(poTax.diskonAmount),
                      )}
                    </td>
                  </tr>
                )}
                {ppnLines.map((l) => (
                  <tr key={l.label}>
                    <td
                      className="border border-slate-900 p-2 text-right font-bold"
                      colSpan={5}
                    >
                      {l.label}
                      {po.po_harga_termasuk_pajak
                        ? " — sudah termasuk harga"
                        : ""}
                    </td>
                    <td className="border border-slate-900 p-2 text-right font-bold">
                      {po.po_harga_termasuk_pajak
                        ? "-"
                        : `+ ${maskedPriceText(canViewPrice, formatCurrency(l.amount))}`}
                    </td>
                  </tr>
                ))}
                {po.po_ongkir > 0 && (
                  <tr>
                    <td
                      className="border border-slate-900 p-2 text-right font-bold"
                      colSpan={5}
                    >
                      Ongkos Kirim
                    </td>
                    <td className="border border-slate-900 p-2 text-right font-bold">
                      +{" "}
                      {maskedPriceText(
                        canViewPrice,
                        formatCurrency(po.po_ongkir),
                      )}
                    </td>
                  </tr>
                )}
                <tr className="bg-slate-100">
                  <td
                    className="border border-slate-900 p-2 text-right font-black"
                    colSpan={5}
                  >
                    Total PO
                  </td>
                  <td className="border border-slate-900 p-2 text-right font-black text-sm">
                    {maskedPriceText(
                      canViewPrice,
                      formatCurrency(poTax.totalPo),
                    )}
                  </td>
                </tr>
                {pphLines.length > 0 && (
                  <>
                    {pphLines.map((l) => (
                      <tr key={l.label}>
                        <td
                          className="border border-slate-900 p-2 text-right font-bold"
                          colSpan={5}
                        >
                          {l.label}
                        </td>
                        <td className="border border-slate-900 p-2 text-right font-bold">
                          -{" "}
                          {maskedPriceText(
                            canViewPrice,
                            formatCurrency(l.amount),
                          )}
                        </td>
                      </tr>
                    ))}
                    <tr>
                      <td
                        className="border border-slate-900 p-2 text-right font-black"
                        colSpan={5}
                      >
                        Dibayar ke Vendor
                      </td>
                      <td className="border border-slate-900 p-2 text-right font-black text-sm">
                        {maskedPriceText(
                          canViewPrice,
                          formatCurrency(poTax.dibayarKeVendor),
                        )}
                      </td>
                    </tr>
                  </>
                )}
              </tfoot>
            </table>
          </div>

          <div className="mt-16">
            <p className="text-[10px] font-bold uppercase text-slate-400 mb-6 text-center tracking-[0.2em]">
              Dokumen ini ditandatangani secara digital oleh:
            </p>
            <div className="flex flex-wrap justify-center gap-x-8 gap-y-12">
              {(po.approvals || []).map((app: any, idx: number) => (
                <div key={idx} className="flex w-45 flex-col items-center">
                  <div className="text-[9px] font-bold text-slate-500 uppercase mb-2 h-4">
                    {app.type || app.role || "Approver"}
                  </div>
                  <div className="h-24 w-full border-b border-slate-900 flex items-center justify-center relative mb-2 p-2">
                    {app.status === "approved" && app.signature_url ? (
                      <img
                        src={app.signature_url}
                        className="max-h-14 max-w-27.5 object-contain mix-blend-multiply"
                        alt="signature"
                      />
                    ) : (
                      <span className="text-[9px] text-slate-200 italic">
                        BELUM TANDA TANGAN
                      </span>
                    )}

                    {app.status === "approved" && (
                      <div className="absolute bottom-1 right-1">
                        <div className="text-[7px] bg-green-50 text-green-700 px-1 border border-green-200 font-bold rounded uppercase">
                          Digitally Verified
                        </div>
                      </div>
                    )}
                  </div>
                  <div className="text-sm font-bold text-slate-900 uppercase">
                    {app.nama}
                  </div>
                  <div className="text-[8px] text-slate-400 font-medium">
                    {app.processed_at
                      ? formatDateTime(app.processed_at)
                      : "Waiting..."}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="mt-20 border-t border-slate-100 pt-6 flex justify-between items-end grayscale opacity-50">
            <div className="text-[8px] font-bold text-slate-400 uppercase space-y-1">
              <p>Printed on: {formatDateTime(new Date())}</p>
              <p>WMS-GMI System Documentation - Secure Record</p>
            </div>
            <div className="text-[8px] font-bold text-slate-400 flex gap-2">
              <div className="border border-slate-200 p-1 px-2 rounded tracking-widest">
                ORIGINAL DOCUMENT
              </div>
            </div>
          </div>
        </div>

        <style jsx global>{`
          @media print {
            body {
              background-color: white !important;
              padding: 0 !important;
              margin: 0 !important;
            }
            .fixed {
              display: none !important;
            }
            @page {
              size: A4;
              margin: 10mm;
            }
            .shadow-lg {
              box-shadow: none !important;
            }
            .border {
              border: 1px solid #111 !important;
            }
            .border-slate-900 {
              border-color: #000 !important;
            }
          }
        `}</style>
      </div>
    </Content>
  );
}
