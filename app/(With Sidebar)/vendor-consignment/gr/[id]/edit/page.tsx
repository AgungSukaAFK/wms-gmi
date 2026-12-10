"use client";

import React, { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { AlertTriangle, ChevronLeft, Loader2, PackageCheck, RotateCcw } from "lucide-react";
import { toast } from "@/lib/toast";
import { createClient } from "@/lib/supabase/client";
import { Content } from "@/components/content";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { DatePickerString } from "@/components/date-picker-string";
import { isConsignmentManager } from "@/lib/vendor-consignment-roles";
import { ALASAN_OPTIONS } from "@/lib/vendor-consignment-labels";
import { getConsignmentGrDetail, updateConsignmentGr } from "@/services/vendor-consignment-actions";
import { useGoBack } from "@/hooks/use-go-back";
import { getSessionUser } from "@/lib/supabase/session-user";

interface EditLine {
  id: number;
  part_number: string;
  part_name: string;
  satuan: string;
  status: string;
  retur_of_gr_kode: string | null;
  qty_kirim_old: number;
  qty_terima_old: number;
  max_kirim: number;
  min_tidak_sesuai: number;
  qty_kirim: number;
  qty_terima: number;
  alasan: string;
  catatan_komplain: string;
}

const HEAD = "text-[10px] font-black uppercase text-muted-foreground";

export default function EditConsignmentGrPage() {
  const params = useParams<{ id: string }>();
  const grId = Number(params.id);
  const router = useRouter();
  const goBack = useGoBack("/vendor-consignment/gr");
  const supabase = createClient();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [allowed, setAllowed] = useState<boolean | null>(null);
  const [gr, setGr] = useState<any>(null);
  const [grTanggal, setGrTanggal] = useState("");
  const [noSj, setNoSj] = useState("");
  const [catatan, setCatatan] = useState("");
  const [alasanEdit, setAlasanEdit] = useState("");
  const [lines, setLines] = useState<EditLine[]>([]);

  useEffect(() => {
    const run = async () => {
      const {
        data: { user },
      } = await getSessionUser(supabase);
      if (user) {
        const { data: roleRows } = await supabase.from("user_roles").select("roles(name)").eq("user_id", user.id);
        setAllowed(isConsignmentManager((roleRows || []).map((r: any) => r.roles?.name).filter(Boolean)));
      } else setAllowed(false);

      const res = await getConsignmentGrDetail(grId);
      if (res.error || !res.data) {
        toast.error(res.error || "GR tidak ditemukan.");
        setLoading(false);
        return;
      }
      const d: any = res.data;
      setGr(d);
      setGrTanggal(String(d.gr_tanggal).slice(0, 10));
      setNoSj(d.no_surat_jalan || "");
      setCatatan(d.catatan || "");
      setLines(
        (d.vendor_consignment_gr_items || []).map((i: any) => ({
          id: i.id,
          part_number: i.part_number,
          part_name: i.part_name,
          satuan: i.satuan,
          status: i.status,
          retur_of_gr_kode: i.retur_of_gr_kode,
          qty_kirim_old: i.qty_kirim,
          qty_terima_old: i.qty_terima,
          max_kirim: i.max_kirim,
          min_tidak_sesuai: i.min_tidak_sesuai,
          qty_kirim: i.qty_kirim,
          qty_terima: i.qty_terima,
          alasan: i.alasan_tidak_sesuai || "",
          catatan_komplain: i.catatan_komplain || "",
        })),
      );
      setLoading(false);
    };
    run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [grId]);

  const update = (id: number, patch: Partial<EditLine>) =>
    setLines((prev) =>
      prev.map((l) => {
        if (l.id !== id) return l;
        const next = { ...l, ...patch };
        next.qty_kirim = Math.max(1, Math.min(next.qty_kirim || 0, next.max_kirim));
        next.qty_terima = Math.max(0, Math.min(next.qty_terima || 0, next.qty_kirim));
        return next;
      }),
    );

  const handleSave = async () => {
    if (!alasanEdit.trim()) return toast.error("Alasan edit wajib diisi.");
    for (const l of lines) {
      const tidak = l.qty_kirim - l.qty_terima;
      if (tidak < l.min_tidak_sesuai)
        return toast.error(`${l.part_number}: qty tidak sesuai minimal ${l.min_tidak_sesuai}.`);
      if (tidak > 0 && !l.alasan) return toast.error(`${l.part_number}: pilih alasan tidak sesuai.`);
      if ((tidak > 0 || l.status === "komplain") && !l.catatan_komplain.trim())
        return toast.error(`${l.part_number}: catatan wajib diisi.`);
    }
    setSaving(true);
    const res = await updateConsignmentGr(grId, {
      gr_tanggal: grTanggal,
      no_surat_jalan: noSj,
      catatan,
      alasan_edit: alasanEdit,
      items: lines.map((l) => ({
        id: l.id,
        qty_kirim: l.qty_kirim,
        qty_terima: l.qty_terima,
        alasan_tidak_sesuai: l.qty_kirim > l.qty_terima ? l.alasan : null,
        catatan_komplain: l.catatan_komplain,
      })),
    });
    setSaving(false);
    if (res.error) return toast.error(res.error);
    toast.success(`GR ${gr.gr_kode} diperbarui.`);
    router.push("/vendor-consignment/gr");
  };

  if (loading || allowed === null)
    return (
      <div className="col-span-12 flex items-center justify-center min-h-[50vh]">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  if (!allowed)
    return (
      <Content>
        <p className="text-sm text-muted-foreground">Hanya moderator/admin/PPIC yang dapat mengedit GR Konsinyasi.</p>
      </Content>
    );
  if (!gr)
    return (
      <Content>
        <p className="text-sm text-muted-foreground">GR tidak ditemukan.</p>
      </Content>
    );

  const stockDelta = lines.reduce((a, l) => a + (l.qty_terima - l.qty_terima_old), 0);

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
            <h1 className="text-xl font-bold text-foreground tracking-tight uppercase">Edit {gr.gr_kode}</h1>
            <p className="text-[10px] text-muted-foreground font-bold uppercase mt-1">
              PR {gr.prs?.pr_kode} · {gr.vendors?.vendor_name} · {gr.cabang?.nama_cabang}
            </p>
          </div>
        </div>
      </Content>

      <Content>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="space-y-1.5">
            <Label className="text-[10px] uppercase font-bold text-muted-foreground">Tanggal Terima</Label>
            <DatePickerString value={grTanggal} onChange={setGrTanggal} className="h-10" />
          </div>
          <div className="space-y-1.5">
            <Label className="text-[10px] uppercase font-bold text-muted-foreground">No. Surat Jalan Supplier</Label>
            <Input value={noSj} onChange={(e) => setNoSj(e.target.value)} className="h-10 text-sm" />
          </div>
          <div className="space-y-1.5">
            <Label className="text-[10px] uppercase font-bold text-muted-foreground">Catatan</Label>
            <Input value={catatan} onChange={(e) => setCatatan(e.target.value)} className="h-10 text-sm" />
          </div>
        </div>
      </Content>

      <Content>
        <div className="border rounded-lg overflow-x-auto">
          <Table>
            <TableHeader className="bg-muted/50">
              <TableRow className="h-10 hover:bg-transparent">
                <TableHead className={HEAD}>Part</TableHead>
                <TableHead className={`w-24 text-center ${HEAD}`}>Qty Kirim</TableHead>
                <TableHead className={`w-24 text-center ${HEAD}`}>Qty Sesuai</TableHead>
                <TableHead className={`w-24 text-center ${HEAD}`}>Tdk Sesuai</TableHead>
                <TableHead className={`w-44 ${HEAD}`}>Alasan</TableHead>
                <TableHead className={`min-w-56 ${HEAD}`}>Catatan</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {lines.map((l) => {
                const tidak = l.qty_kirim - l.qty_terima;
                const komplain = tidak > 0 || l.status === "komplain";
                return (
                  <TableRow key={l.id} className="h-14">
                    <TableCell>
                      <span className="font-semibold text-xs">{l.part_name}</span>
                      <code className="block text-[10px] text-muted-foreground">{l.part_number}</code>
                      {l.retur_of_gr_kode && (
                        <span className="mt-1 flex items-center gap-1 text-[10px] font-semibold text-blue-700 dark:text-blue-300">
                          <RotateCcw className="h-3 w-3" /> Kirim ulang retur {l.retur_of_gr_kode}
                        </span>
                      )}
                    </TableCell>
                    <TableCell>
                      <Input
                        type="number"
                        min={1}
                        max={l.max_kirim}
                        value={l.qty_kirim}
                        onChange={(e) => update(l.id, { qty_kirim: parseInt(e.target.value) || 0 })}
                        className="h-8 w-20 mx-auto text-center text-xs"
                      />
                      <span className="block text-center text-[9px] text-muted-foreground mt-0.5">maks {l.max_kirim}</span>
                    </TableCell>
                    <TableCell>
                      <Input
                        type="number"
                        min={0}
                        max={l.qty_kirim}
                        value={l.qty_terima}
                        onChange={(e) => update(l.id, { qty_terima: parseInt(e.target.value) || 0 })}
                        className="h-8 w-20 mx-auto text-center text-xs"
                      />
                      {l.qty_terima !== l.qty_terima_old && (
                        <span className="block text-center text-[9px] font-bold text-amber-700 mt-0.5">
                          stok {l.qty_terima > l.qty_terima_old ? "+" : ""}
                          {l.qty_terima - l.qty_terima_old}
                        </span>
                      )}
                    </TableCell>
                    <TableCell className={`text-center text-xs font-bold ${tidak > 0 ? "text-destructive" : "text-muted-foreground"}`}>
                      {tidak}
                      {l.min_tidak_sesuai > 0 && (
                        <span className="block text-[9px] font-medium text-muted-foreground">min {l.min_tidak_sesuai}</span>
                      )}
                    </TableCell>
                    <TableCell>
                      {tidak > 0 ? (
                        <Select value={l.alasan} onValueChange={(v) => update(l.id, { alasan: v })}>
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
                    <TableCell>
                      {komplain ? (
                        <Input
                          value={l.catatan_komplain}
                          onChange={(e) => update(l.id, { catatan_komplain: e.target.value })}
                          className="h-8 text-xs"
                        />
                      ) : (
                        <span className="text-[10px] text-muted-foreground">-</span>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
        <p className="mt-3 text-[11px] text-muted-foreground flex items-start gap-1.5">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500 mt-0.5" />
          Perubahan qty sesuai langsung mengoreksi stok konsinyasi (kartu stok &quot;Edit GR&quot;). Pengurangan ditolak
          kalau barangnya sudah ditransfer/dipakai. Qty tidak sesuai tidak bisa di bawah yang sudah dikirim ulang,
          ditutup, atau diserahkan lewat Surat Retur.
        </p>
      </Content>

      <Content>
        <div className="flex flex-col md:flex-row gap-4 md:items-end justify-between">
          <div className="flex-1 space-y-1.5 max-w-xl">
            <Label className="text-[10px] uppercase font-bold text-muted-foreground">Alasan Edit (wajib)</Label>
            <Textarea
              value={alasanEdit}
              onChange={(e) => setAlasanEdit(e.target.value)}
              placeholder="mis. salah input qty sesuai, surat jalan salah ketik"
              className="min-h-16 resize-none text-xs"
            />
          </div>
          <div className="flex items-center gap-4">
            {stockDelta !== 0 && (
              <Badge variant="outline" className="text-xs">
                Koreksi stok: {stockDelta > 0 ? "+" : ""}
                {stockDelta}
              </Badge>
            )}
            <Button className="h-10 px-6 font-bold" onClick={handleSave} disabled={saving}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : "Simpan Perubahan"}
            </Button>
          </div>
        </div>
      </Content>
    </>
  );
}
