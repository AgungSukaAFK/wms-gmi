"use client";

import React, { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Content } from "@/components/content";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ChevronLeft, PackageCheck, Loader2, Calendar as CalendarIcon, AlertTriangle, RotateCcw } from "lucide-react";
import { toast } from "@/lib/toast";
import { DatePickerString } from "@/components/date-picker-string";
import { toYmdLocal } from "@/lib/utils";
import {
  createConsignmentGr,
  getConsignmentPrOptionsForGr,
} from "@/services/vendor-consignment-actions";
import { useGoBack } from "@/hooks/use-go-back";
import { ALASAN_LABEL, ALASAN_OPTIONS } from "@/lib/vendor-consignment-labels";

interface GrLine {
  key: string;
  pr_item_id: number;
  /** Diisi untuk baris kirim ulang retur GR sebelumnya. */
  retur_of_item_id: number | null;
  retur_info: string | null;
  part_number: string;
  part_name: string;
  satuan: string;
  /** Batas qty kirim: sisa PR (baris biasa) / sisa retur (kirim ulang). */
  max: number;
  qty_kirim: number;
  qty_terima: number;
  komplain: boolean;
  alasan: string;
  catatan_komplain: string;
}

function CreateConsignmentGrForm() {
  const router = useRouter();
  const goBack = useGoBack("/vendor-consignment/gr");
  const searchParams = useSearchParams();
  const presetRetur = Number(searchParams.get("retur")) || null;
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [prOptions, setPrOptions] = useState<any[]>([]);
  const [prId, setPrId] = useState<string>(searchParams.get("pr") || "");
  const [grTanggal, setGrTanggal] = useState(toYmdLocal());
  const [noSj, setNoSj] = useState("");
  const [catatan, setCatatan] = useState("");
  const [lines, setLines] = useState<GrLine[]>([]);

  useEffect(() => {
    getConsignmentPrOptionsForGr().then((res) => {
      if (res.error) toast.error(res.error);
      setPrOptions(res.data || []);
      setLoading(false);
    });
  }, []);

  const selectedPr = prOptions.find((p) => String(p.id) === prId);

  useEffect(() => {
    if (!selectedPr) {
      setLines([]);
      return;
    }
    const next: GrLine[] = [];
    for (const i of selectedPr.pr_items || []) {
      for (const r of i.open_retur || []) {
        const preset = presetRetur === r.gr_item_id ? r.qty_outstanding : 0;
        next.push({
          key: `r-${r.gr_item_id}`,
          pr_item_id: i.id,
          retur_of_item_id: r.gr_item_id,
          retur_info: `${r.gr_kode} · ${ALASAN_LABEL[r.alasan] || "Komplain"}${r.catatan ? `: ${r.catatan}` : ""}`,
          part_number: i.part_number,
          part_name: i.part_name,
          satuan: i.satuan,
          max: r.qty_outstanding,
          qty_kirim: preset,
          qty_terima: preset,
          komplain: false,
          alasan: "",
          catatan_komplain: "",
        });
      }
      if (i.sisa_gr > 0) {
        const qty = presetRetur ? 0 : i.sisa_gr;
        next.push({
          key: `n-${i.id}`,
          pr_item_id: i.id,
          retur_of_item_id: null,
          retur_info: null,
          part_number: i.part_number,
          part_name: i.part_name,
          satuan: i.satuan,
          max: i.sisa_gr,
          qty_kirim: qty,
          qty_terima: qty,
          komplain: false,
          alasan: "",
          catatan_komplain: "",
        });
      }
    }
    // Baris kirim ulang di atas supaya tidak terlewat.
    next.sort((a, b) => Number(!!b.retur_of_item_id) - Number(!!a.retur_of_item_id));
    setLines(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prId, prOptions]);

  const update = (key: string, patch: Partial<GrLine>) =>
    setLines((prev) =>
      prev.map((l) => {
        if (l.key !== key) return l;
        const next = { ...l, ...patch };
        next.qty_kirim = Math.max(0, Math.min(next.qty_kirim || 0, next.max));
        next.qty_terima = Math.max(0, Math.min(next.qty_terima || 0, next.qty_kirim));
        if (next.qty_terima < next.qty_kirim) next.komplain = true;
        return next;
      }),
    );

  const handleSubmit = async () => {
    if (!selectedPr) return toast.error("Pilih PR Konsinyasi.");
    if (!noSj.trim()) return toast.error("No. surat jalan supplier wajib diisi.");
    const active = lines.filter((l) => l.qty_kirim > 0);
    if (active.length === 0) return toast.error("Isi qty kirim minimal satu item.");
    const noAlasan = active.find((l) => l.qty_terima < l.qty_kirim && !l.alasan);
    if (noAlasan) return toast.error(`Pilih alasan tidak sesuai untuk ${noAlasan.part_number}.`);
    const noNote = active.find((l) => l.komplain && !l.catatan_komplain.trim());
    if (noNote) return toast.error(`Isi catatan untuk ${noNote.part_number}.`);

    setSaving(true);
    const res = await createConsignmentGr({
      gr_tanggal: grTanggal,
      pr_id: selectedPr.id,
      no_surat_jalan: noSj,
      catatan,
      items: active.map((l) => ({
        pr_item_id: l.pr_item_id,
        retur_of_item_id: l.retur_of_item_id,
        qty_kirim: l.qty_kirim,
        qty_terima: l.qty_terima,
        status: l.komplain ? "komplain" : "sesuai",
        alasan_tidak_sesuai: l.qty_terima < l.qty_kirim ? l.alasan : null,
        catatan_komplain: l.catatan_komplain,
      })),
    });
    setSaving(false);
    if (res.error) return toast.error(res.error);
    toast.success(`GR ${res.data?.gr_kode} tersimpan, barang sesuai masuk stok konsinyasi.`);
    router.push("/vendor-consignment/gr");
  };

  if (loading) {
    return (
      <div className="col-span-12 flex items-center justify-center min-h-[50vh]">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const totalTerima = lines.reduce((a, l) => a + (l.qty_kirim > 0 ? l.qty_terima : 0), 0);
  const totalTolak = lines.reduce((a, l) => a + (l.qty_kirim > 0 ? l.qty_kirim - l.qty_terima : 0), 0);

  return (
    <>
      <Content>
        <div className="flex items-center gap-3">
          <Button variant="ghost" size="icon" className="h-8 w-8 rounded-full" onClick={goBack}>
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <div className="h-10 w-10 bg-primary rounded flex items-center justify-center text-primary-foreground">
            <PackageCheck className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-foreground tracking-tight uppercase">GR Konsinyasi</h1>
            <p className="text-[10px] text-muted-foreground font-bold uppercase mt-1">
              Warehouse menerima & cek barang titipan supplier sesuai PR
            </p>
          </div>
        </div>
      </Content>

      <Content>
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
          <div className="space-y-1.5 xl:col-span-2">
            <Label className="text-[10px] uppercase font-bold text-muted-foreground">PR Konsinyasi</Label>
            <Select value={prId} onValueChange={setPrId}>
              <SelectTrigger className="h-10 text-sm font-bold">
                <SelectValue placeholder="Pilih PR Konsinyasi yang masih punya sisa / retur..." />
              </SelectTrigger>
              <SelectContent>
                {prOptions.map((p) => (
                  <SelectItem key={p.id} value={String(p.id)}>
                    {p.pr_kode} · {p.vendors?.vendor_name} · {p.cabang?.nama_cabang}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {prOptions.length === 0 && (
              <p className="text-[10px] text-muted-foreground">
                Tidak ada PR Konsinyasi approved yang masih punya sisa barang / retur menunggu kirim ulang.
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label className="text-[10px] uppercase font-bold text-muted-foreground flex items-center gap-1.5">
              <CalendarIcon className="h-3 w-3" /> Tanggal Terima
            </Label>
            <DatePickerString value={grTanggal} onChange={setGrTanggal} className="h-10" />
          </div>
          <div className="space-y-1.5">
            <Label className="text-[10px] uppercase font-bold text-muted-foreground">No. Surat Jalan Supplier</Label>
            <Input
              value={noSj}
              onChange={(e) => setNoSj(e.target.value)}
              placeholder="Surat jalan distempel & ditandatangani"
              className="h-10 text-sm"
            />
          </div>
          {selectedPr && (
            <div className="md:col-span-2 xl:col-span-4 flex flex-wrap gap-2 text-xs">
              <Badge variant="outline">Vendor: {selectedPr.vendors?.vendor_name}</Badge>
              <Badge variant="outline">Gudang penerima: {selectedPr.cabang?.nama_cabang}</Badge>
            </div>
          )}
        </div>
      </Content>

      <Content>
        <div className="border rounded-lg overflow-x-auto">
          <Table>
            <TableHeader className="bg-muted/50">
              <TableRow className="h-10 hover:bg-transparent">
                <TableHead className="text-[10px] font-black uppercase text-muted-foreground">Part</TableHead>
                <TableHead className="w-28 text-center text-[10px] font-black uppercase text-muted-foreground">Sisa</TableHead>
                <TableHead className="w-24 text-center text-[10px] font-black uppercase text-muted-foreground">Qty Kirim</TableHead>
                <TableHead className="w-24 text-center text-[10px] font-black uppercase text-muted-foreground">Qty Sesuai</TableHead>
                <TableHead className="w-20 text-center text-[10px] font-black uppercase text-muted-foreground">Tdk Sesuai</TableHead>
                <TableHead className="w-44 text-[10px] font-black uppercase text-muted-foreground">Alasan</TableHead>
                <TableHead className="w-20 text-center text-[10px] font-black uppercase text-muted-foreground">Komplain</TableHead>
                <TableHead className="min-w-56 text-[10px] font-black uppercase text-muted-foreground">Catatan</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {lines.length === 0 ? (
                <TableRow className="h-24 hover:bg-transparent">
                  <TableCell colSpan={8} className="text-center text-xs italic text-muted-foreground">
                    {selectedPr ? "Semua item PR ini sudah diterima." : "Pilih PR Konsinyasi dulu."}
                  </TableCell>
                </TableRow>
              ) : (
                lines.map((l) => {
                  const tidak = l.qty_kirim - l.qty_terima;
                  return (
                    <TableRow key={l.key} className={`h-14 ${l.retur_of_item_id ? "bg-blue-50/60 dark:bg-blue-950/20" : ""}`}>
                      <TableCell>
                        <span className="font-semibold text-xs">{l.part_name}</span>
                        <code className="block text-[10px] text-muted-foreground">{l.part_number}</code>
                        {l.retur_of_item_id && (
                          <span className="mt-1 flex items-center gap-1 text-[10px] font-semibold text-blue-700 dark:text-blue-300">
                            <RotateCcw className="h-3 w-3 shrink-0" /> Kirim ulang retur {l.retur_info}
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="text-center text-xs font-bold">
                        {l.max} {l.satuan}
                        <span className="block text-[9px] font-medium text-muted-foreground">
                          {l.retur_of_item_id ? "sisa retur" : "sisa PR"}
                        </span>
                      </TableCell>
                      <TableCell>
                        <Input
                          type="number"
                          min={0}
                          max={l.max}
                          value={l.qty_kirim}
                          onChange={(e) => update(l.key, { qty_kirim: parseInt(e.target.value) || 0 })}
                          className="h-8 w-20 mx-auto text-center text-xs"
                        />
                      </TableCell>
                      <TableCell>
                        <Input
                          type="number"
                          min={0}
                          max={l.qty_kirim}
                          value={l.qty_terima}
                          disabled={l.qty_kirim <= 0}
                          onChange={(e) => update(l.key, { qty_terima: parseInt(e.target.value) || 0 })}
                          className="h-8 w-20 mx-auto text-center text-xs"
                        />
                      </TableCell>
                      <TableCell className={`text-center text-xs font-bold ${tidak > 0 ? "text-destructive" : "text-muted-foreground"}`}>
                        {tidak}
                      </TableCell>
                      <TableCell>
                        {tidak > 0 ? (
                          <Select value={l.alasan} onValueChange={(v) => update(l.key, { alasan: v })}>
                            <SelectTrigger className="h-8 text-xs">
                              <SelectValue placeholder="Pilih alasan..." />
                            </SelectTrigger>
                            <SelectContent>
                              {ALASAN_OPTIONS.map((o) => (
                                <SelectItem key={o.value} value={o.value}>
                                  {o.label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        ) : (
                          <span className="text-[10px] text-muted-foreground">-</span>
                        )}
                      </TableCell>
                      <TableCell className="text-center">
                        <Checkbox
                          checked={l.komplain}
                          disabled={l.qty_kirim <= 0 || tidak > 0}
                          onCheckedChange={(v) => update(l.key, { komplain: Boolean(v) })}
                        />
                      </TableCell>
                      <TableCell>
                        {l.komplain ? (
                          <Input
                            value={l.catatan_komplain}
                            onChange={(e) => update(l.key, { catatan_komplain: e.target.value })}
                            placeholder={tidak > 0 ? `${tidak} tidak sesuai: detail kondisi barang...` : "Keterangan komplain..."}
                            className="h-8 text-xs"
                          />
                        ) : (
                          <span className="text-[10px] text-muted-foreground">-</span>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </div>
        <p className="mt-3 text-[11px] text-muted-foreground flex items-start gap-1.5">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500 mt-0.5" />
          Hanya qty sesuai yang masuk stok konsinyasi. Qty tidak sesuai jadi retur: barangnya diserahkan
          ke supplier lewat Surat Retur (menu Retur Konsinyasi), dan qty-nya dikunci dari sisa PR sampai
          supplier kirim ulang (baris biru &quot;Kirim ulang retur&quot; di GR berikutnya) atau returnya ditutup.
        </p>
      </Content>

      <Content>
        <div className="flex flex-col md:flex-row gap-4 md:items-end justify-between">
          <div className="flex-1 space-y-1.5 max-w-xl">
            <Label className="text-[10px] uppercase font-bold text-muted-foreground">Catatan</Label>
            <Textarea
              value={catatan}
              onChange={(e) => setCatatan(e.target.value)}
              placeholder="Opsional (lokasi rak khusus consignment, dll)"
              className="min-h-16 resize-none text-xs"
            />
          </div>
          <div className="flex items-center gap-4">
            <div className="text-right text-xs">
              <div>
                Masuk stok: <span className="font-bold">{totalTerima}</span>
              </div>
              <div className="text-muted-foreground">
                Tidak sesuai (retur): <span className="font-bold">{totalTolak}</span>
              </div>
            </div>
            <Button className="h-10 px-6 font-bold" onClick={handleSubmit} disabled={saving || !selectedPr}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : "Simpan GR"}
            </Button>
          </div>
        </div>
      </Content>
    </>
  );
}

export default function CreateConsignmentGrPage() {
  return (
    <Suspense
      fallback={
        <div className="col-span-12 flex items-center justify-center min-h-[50vh]">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      }
    >
      <CreateConsignmentGrForm />
    </Suspense>
  );
}
