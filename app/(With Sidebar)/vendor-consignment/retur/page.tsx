"use client";

import React, { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Loader2, Undo2, Truck, RotateCcw, XCircle, Printer, Trash2, FileText } from "lucide-react";
import { toast } from "@/lib/toast";
import { createClient } from "@/lib/supabase/client";
import { Content } from "@/components/content";
import { ListSearchInput } from "@/components/list-search-input";
import { DatePickerString } from "@/components/date-picker-string";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { RowActionsMenu } from "@/components/row-actions-menu";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useUrlListState } from "@/hooks/use-url-list-state";
import { useUrlSearchInput } from "@/hooks/use-url-search-input";
import { formatDate, toYmdLocal } from "@/lib/utils";
import { CONSIGNMENT_MANAGER_ROLES, isConsignmentManager } from "@/lib/vendor-consignment-roles";
import { ALASAN_LABEL, returStatusLabel } from "@/lib/vendor-consignment-labels";
import {
  closeConsignmentRetur,
  createConsignmentRetur,
  deleteConsignmentRetur,
  getConsignmentReturDocs,
  getConsignmentReturList,
} from "@/services/vendor-consignment-actions";
import { getSessionUser } from "@/lib/supabase/session-user";

const HEAD = "text-[10px] font-black uppercase text-muted-foreground";

const STATUS_OPTIONS = [
  { value: "aktif", label: "Belum tuntas" },
  { value: "serah", label: "Menunggu diserahkan" },
  { value: "kirim_ulang", label: "Menunggu kirim ulang" },
  { value: "selesai", label: "Selesai" },
  { value: "all", label: "Semua" },
];

export default function ConsignmentReturPage() {
  const supabase = createClient();
  const urlState = useUrlListState();
  const debouncedSearch = urlState.get("search");
  const [searchQuery, setSearchQuery] = useUrlSearchInput(debouncedSearch, (value) =>
    urlState.set({ search: value }),
  );
  const tab = urlState.get("tab", "barang");
  const statusFilter = urlState.get("status", "aktif");

  const [roles, setRoles] = useState<string[]>([]);
  const [userId, setUserId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [items, setItems] = useState<any[]>([]);
  const [docs, setDocs] = useState<any[]>([]);
  const [selected, setSelected] = useState<Set<number>>(new Set());

  // Dialog Surat Retur
  const [serahOpen, setSerahOpen] = useState(false);
  const [serahQty, setSerahQty] = useState<Record<number, number>>({});
  const [rtTanggal, setRtTanggal] = useState(toYmdLocal());
  const [penerima, setPenerima] = useState("");
  const [noRef, setNoRef] = useState("");
  const [rtCatatan, setRtCatatan] = useState("");
  const [saving, setSaving] = useState(false);

  // Tutup retur
  const [closeTarget, setCloseTarget] = useState<any | null>(null);
  const [closeNote, setCloseNote] = useState("");
  const [deleteDoc, setDeleteDoc] = useState<any | null>(null);

  const isMod = isConsignmentManager(roles);
  const canClose = roles.some((r) => [...CONSIGNMENT_MANAGER_ROLES, "purchasing"].includes(r));

  const load = async () => {
    setLoading(true);
    const [a, b] = await Promise.all([getConsignmentReturList(), getConsignmentReturDocs()]);
    if (a.error) toast.error(a.error);
    if (b.error) toast.error(b.error);
    setItems(a.data || []);
    setDocs(b.data || []);
    setSelected(new Set());
    setLoading(false);
  };

  useEffect(() => {
    const init = async () => {
      const {
        data: { user },
      } = await getSessionUser(supabase);
      if (!user) return;
      setUserId(user.id);
      const { data: roleRows } = await supabase.from("user_roles").select("roles(name)").eq("user_id", user.id);
      setRoles((roleRows || []).map((r: any) => r.roles?.name).filter(Boolean));
    };
    init();
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const q = debouncedSearch.toLowerCase();
  const filteredItems = useMemo(
    () =>
      items.filter((i) => {
        const st = returStatusLabel(i.retur).key;
        if (statusFilter === "aktif" && st === "selesai") return false;
        if (statusFilter === "serah" && !(i.retur?.qty_perlu_serah > 0)) return false;
        if (statusFilter === "kirim_ulang" && !(i.retur?.qty_outstanding > 0)) return false;
        if (statusFilter === "selesai" && st !== "selesai") return false;
        if (!q) return true;
        return [
          i.gr?.gr_kode,
          i.gr?.prs?.pr_kode,
          i.gr?.no_surat_jalan,
          i.gr?.vendors?.vendor_name,
          i.part_number,
          i.part_name,
        ].some((v) => v?.toLowerCase().includes(q));
      }),
    [items, statusFilter, q],
  );

  const filteredDocs = useMemo(
    () =>
      docs.filter(
        (d) =>
          !q ||
          [d.rt_kode, d.vendors?.vendor_name, d.cabang?.nama_cabang, d.penerima, d.no_referensi].some((v) =>
            v?.toLowerCase().includes(q),
          ) ||
          (d.vendor_consignment_retur_items || []).some((i: any) => i.part_number?.toLowerCase().includes(q)),
      ),
    [docs, q],
  );

  const selectedItems = items.filter((i) => selected.has(i.id));

  const toggle = (id: number) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const openSerah = (list: any[]) => {
    if (list.length === 0) return toast.error("Pilih barang yang akan diserahkan.");
    const v = list[0].gr?.vendor_id;
    const c = list[0].gr?.cabang_id;
    if (list.some((i) => i.gr?.vendor_id !== v || i.gr?.cabang_id !== c))
      return toast.error("Satu Surat Retur hanya untuk satu vendor dan satu gudang.");
    setSelected(new Set(list.map((i) => i.id)));
    setSerahQty(Object.fromEntries(list.map((i) => [i.id, i.retur.qty_perlu_serah])));
    setRtTanggal(toYmdLocal());
    setPenerima("");
    setNoRef("");
    setRtCatatan("");
    setSerahOpen(true);
  };

  const saveSerah = async () => {
    setSaving(true);
    const res = await createConsignmentRetur({
      rt_tanggal: rtTanggal,
      penerima,
      no_referensi: noRef,
      catatan: rtCatatan,
      items: selectedItems.map((i) => ({ gr_item_id: i.id, qty: Number(serahQty[i.id]) || 0 })),
    });
    setSaving(false);
    if (res.error) return toast.error(res.error);
    toast.success(`Surat Retur ${res.data?.rt_kode} dibuat.`);
    setSerahOpen(false);
    window.open(`/vendor-consignment/retur/${res.data?.id}/print`, "_blank");
    load();
  };

  const saveClose = async () => {
    if (!closeTarget) return;
    setSaving(true);
    const res = await closeConsignmentRetur(closeTarget.id, closeNote);
    setSaving(false);
    if (res.error) return toast.error(res.error);
    toast.success("Retur ditutup, sisa qty kembali jadi sisa PR.");
    setCloseTarget(null);
    load();
  };

  const handleDeleteDoc = async () => {
    if (!deleteDoc) return;
    const res = await deleteConsignmentRetur(deleteDoc.id);
    if (res.error) {
      toast.error(res.error);
      return;
    }
    toast.success("Surat Retur dihapus.");
    load();
  };

  const selectable = (i: any) => (i.retur?.qty_perlu_serah || 0) > 0;
  const selectableRows = filteredItems.filter(selectable);

  return (
    <>
      <Content>
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 bg-primary rounded flex items-center justify-center shadow-sm text-primary-foreground">
              <Undo2 className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-xl font-bold text-foreground tracking-tight uppercase">Retur Konsinyasi</h1>
              <p className="text-[10px] text-muted-foreground font-bold uppercase mt-1">
                Barang tidak sesuai saat GR · serah ke supplier · kirim ulang
              </p>
            </div>
          </div>
          {tab === "barang" && (
            <Button
              className="h-9 gap-2 text-xs font-bold uppercase"
              disabled={selectedItems.length === 0}
              onClick={() => openSerah(selectedItems)}
            >
              <Truck className="h-4 w-4" /> Buat Surat Retur ({selectedItems.length})
            </Button>
          )}
        </div>
      </Content>

      <Content>
        <div className="space-y-3">
          <div className="flex flex-col md:flex-row gap-3">
            <div className="flex-1">
              <ListSearchInput
                placeholder="Cari kode GR/Surat Retur, PR, vendor, part..."
                value={searchQuery}
                onChange={setSearchQuery}
                searchableFields={["Kode GR", "Surat Retur", "PR", "Vendor", "Part"]}
              />
            </div>
            {tab === "barang" && (
              <Select value={statusFilter} onValueChange={(v) => urlState.set({ status: v === "aktif" ? "" : v })}>
                <SelectTrigger className="h-9 w-full md:w-56 text-xs font-semibold">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {STATUS_OPTIONS.map((o) => (
                    <SelectItem key={o.value} value={o.value}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>
          <p className="text-[11px] text-muted-foreground">
            Alur: GR mencatat qty tidak sesuai → barang diserahkan ke supplier lewat <b>Surat Retur</b> → supplier
            kirim ulang, diterima lewat <b>Terima Kirim Ulang</b> (GR baru yang terhubung ke retur ini). Kalau supplier
            tidak mengganti, <b>Tutup tanpa kirim ulang</b> dan qty-nya kembali jadi sisa PR. Alasan &quot;kurang&quot;
            tidak perlu Surat Retur (barangnya memang tidak datang).
          </p>
        </div>
      </Content>

      <Content>
        <Tabs value={tab} onValueChange={(v) => urlState.set({ tab: v === "barang" ? "" : v })}>
          <TabsList>
            <TabsTrigger value="barang">Barang Retur ({filteredItems.length})</TabsTrigger>
            <TabsTrigger value="surat">Surat Retur ({filteredDocs.length})</TabsTrigger>
          </TabsList>

          <TabsContent value="barang" className="mt-3">
            <div className="border rounded-md overflow-x-auto">
              <Table className="min-w-[1200px]">
                <TableHeader className="bg-muted/50">
                  <TableRow className="h-10 hover:bg-transparent">
                    <TableHead className="w-10">
                      <Checkbox
                        checked={selectableRows.length > 0 && selectableRows.every((i) => selected.has(i.id))}
                        onCheckedChange={(v) => setSelected(v ? new Set(selectableRows.map((i) => i.id)) : new Set())}
                      />
                    </TableHead>
                    <TableHead className={HEAD}>GR</TableHead>
                    <TableHead className={HEAD}>Vendor / Gudang</TableHead>
                    <TableHead className={HEAD}>Part</TableHead>
                    <TableHead className={`text-right ${HEAD}`}>Tdk Sesuai</TableHead>
                    <TableHead className={HEAD}>Alasan</TableHead>
                    <TableHead className={`text-right ${HEAD}`}>Diserahkan</TableHead>
                    <TableHead className={`text-right ${HEAD}`}>Kirim Ulang</TableHead>
                    <TableHead className={`text-right ${HEAD}`}>Sisa</TableHead>
                    <TableHead className={HEAD}>Status</TableHead>
                    <TableHead className={`w-16 text-right pr-4 ${HEAD}`}>Aksi</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {loading ? (
                    Array.from({ length: 6 }, (_, k) => (
                      <TableRow key={k}>
                        <TableCell colSpan={11}>
                          <Skeleton className="h-8 w-full" />
                        </TableCell>
                      </TableRow>
                    ))
                  ) : filteredItems.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={11} className="h-32 text-center text-xs text-muted-foreground">
                        Tidak ada barang retur.
                      </TableCell>
                    </TableRow>
                  ) : (
                    filteredItems.map((i) => {
                      const st = returStatusLabel(i.retur);
                      return (
                        <TableRow key={i.id} className="h-14 align-top">
                          <TableCell>
                            {selectable(i) && <Checkbox checked={selected.has(i.id)} onCheckedChange={() => toggle(i.id)} />}
                          </TableCell>
                          <TableCell className="text-xs">
                            <span className="font-bold">{i.gr?.gr_kode}</span>
                            <span className="block text-[10px] text-muted-foreground">
                              {formatDate(i.gr?.gr_tanggal)} · PR {i.gr?.prs?.pr_kode}
                            </span>
                            {i.retur_of_gr_kode && (
                              <span className="flex items-center gap-1 text-[10px] text-blue-700 dark:text-blue-300">
                                <RotateCcw className="h-3 w-3" /> kirim ulang {i.retur_of_gr_kode}
                              </span>
                            )}
                          </TableCell>
                          <TableCell className="text-xs">
                            {i.gr?.vendors?.vendor_name}
                            <span className="block text-[10px] text-muted-foreground">{i.gr?.cabang?.nama_cabang}</span>
                          </TableCell>
                          <TableCell>
                            <code className="block text-xs font-bold">{i.part_number}</code>
                            <span className="block text-[10px] text-muted-foreground">{i.part_name}</span>
                          </TableCell>
                          <TableCell className="text-right text-xs font-bold text-destructive">
                            {i.retur?.qty_tidak_sesuai} {i.satuan}
                          </TableCell>
                          <TableCell className="text-xs max-w-56">
                            <span className="font-semibold">
                              {ALASAN_LABEL[i.alasan_tidak_sesuai] || "Komplain (data lama)"}
                            </span>
                            <span className="block text-[10px] text-muted-foreground">{i.catatan_komplain}</span>
                            {i.catatan_resolusi && (
                              <span className="block text-[10px] text-green-700">Tutup: {i.catatan_resolusi}</span>
                            )}
                          </TableCell>
                          <TableCell className="text-right text-xs">
                            {i.retur?.qty_diserahkan}
                            {(i.serah_list || []).length > 0 && (
                              <span className="block text-[10px] text-muted-foreground">
                                {i.serah_list.map((x: any) => x.rt_kode).join(", ")}
                              </span>
                            )}
                          </TableCell>
                          <TableCell className="text-right text-xs">
                            {i.retur?.qty_kirim_ulang}
                            {(i.kirim_ulang_list || []).length > 0 && (
                              <span className="block text-[10px] text-muted-foreground">
                                {i.kirim_ulang_list.map((x: any) => x.gr_kode).join(", ")}
                              </span>
                            )}
                            {i.retur?.qty_ditutup > 0 && (
                              <span className="block text-[10px] text-muted-foreground">ditutup {i.retur.qty_ditutup}</span>
                            )}
                          </TableCell>
                          <TableCell className="text-right text-xs font-bold">{i.retur?.qty_outstanding}</TableCell>
                          <TableCell>
                            <Badge variant="outline" className={`text-[9px] font-bold border-0 ${st.tone}`}>
                              {st.label}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-right pr-4">
                            <RowActionsMenu>
                              {i.retur?.qty_outstanding > 0 && (
                                <DropdownMenuItem asChild>
                                  <Link href={`/vendor-consignment/gr/create?pr=${i.gr?.pr_id}&retur=${i.id}`}>
                                    <RotateCcw className="mr-2 h-4 w-4" /> Terima Kirim Ulang
                                  </Link>
                                </DropdownMenuItem>
                              )}
                              {selectable(i) && (
                                <DropdownMenuItem onSelect={() => openSerah([i])}>
                                  <Truck className="mr-2 h-4 w-4" /> Buat Surat Retur
                                </DropdownMenuItem>
                              )}
                              {i.retur?.qty_outstanding > 0 && canClose && (
                                <DropdownMenuItem
                                  onSelect={() => {
                                    setCloseTarget(i);
                                    setCloseNote("");
                                  }}
                                >
                                  <XCircle className="mr-2 h-4 w-4" /> Tutup tanpa kirim ulang
                                </DropdownMenuItem>
                              )}
                              <DropdownMenuItem asChild>
                                <Link href={`/vendor-consignment/gr?search=${encodeURIComponent(i.gr?.gr_kode || "")}`}>
                                  <FileText className="mr-2 h-4 w-4" /> Lihat GR
                                </Link>
                              </DropdownMenuItem>
                            </RowActionsMenu>
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>
          </TabsContent>

          <TabsContent value="surat" className="mt-3">
            <div className="border rounded-md overflow-x-auto">
              <Table className="min-w-[900px]">
                <TableHeader className="bg-muted/50">
                  <TableRow className="h-10 hover:bg-transparent">
                    <TableHead className={HEAD}>No. Surat Retur</TableHead>
                    <TableHead className={HEAD}>Tanggal</TableHead>
                    <TableHead className={HEAD}>Vendor / Gudang</TableHead>
                    <TableHead className={HEAD}>Penerima</TableHead>
                    <TableHead className={HEAD}>Barang</TableHead>
                    <TableHead className={`text-right ${HEAD}`}>Total Qty</TableHead>
                    <TableHead className={`w-16 text-right pr-4 ${HEAD}`}>Aksi</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {loading ? (
                    <TableRow>
                      <TableCell colSpan={7}>
                        <Skeleton className="h-8 w-full" />
                      </TableCell>
                    </TableRow>
                  ) : filteredDocs.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={7} className="h-32 text-center text-xs text-muted-foreground">
                        Belum ada Surat Retur.
                      </TableCell>
                    </TableRow>
                  ) : (
                    filteredDocs.map((d) => {
                      const its = d.vendor_consignment_retur_items || [];
                      return (
                        <TableRow key={d.id} className="h-12">
                          <TableCell className="text-xs font-bold">{d.rt_kode}</TableCell>
                          <TableCell className="text-xs whitespace-nowrap">{formatDate(d.rt_tanggal)}</TableCell>
                          <TableCell className="text-xs">
                            {d.vendors?.vendor_name}
                            <span className="block text-[10px] text-muted-foreground">{d.cabang?.nama_cabang}</span>
                          </TableCell>
                          <TableCell className="text-xs">
                            {d.penerima || "-"}
                            {d.no_referensi && <span className="block text-[10px] text-muted-foreground">Ref {d.no_referensi}</span>}
                          </TableCell>
                          <TableCell className="text-[11px] max-w-72">
                            {its.map((x: any) => `${x.part_number} (${x.qty})`).join(", ")}
                          </TableCell>
                          <TableCell className="text-right text-xs font-bold">
                            {its.reduce((a: number, x: any) => a + x.qty, 0)}
                          </TableCell>
                          <TableCell className="text-right pr-4">
                            <RowActionsMenu>
                              <DropdownMenuItem asChild>
                                <Link href={`/vendor-consignment/retur/${d.id}/print`} target="_blank">
                                  <Printer className="mr-2 h-4 w-4" /> Cetak
                                </Link>
                              </DropdownMenuItem>
                              {(isMod || d.created_by === userId) && (
                                <DropdownMenuItem
                                  className="text-destructive focus:text-destructive"
                                  onSelect={() => setDeleteDoc(d)}
                                >
                                  <Trash2 className="mr-2 h-4 w-4" /> Hapus
                                </DropdownMenuItem>
                              )}
                            </RowActionsMenu>
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>
          </TabsContent>
        </Tabs>
      </Content>

      <Dialog open={serahOpen} onOpenChange={setSerahOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Buat Surat Retur</DialogTitle>
            <DialogDescription>
              {selectedItems[0]?.gr?.vendors?.vendor_name} · {selectedItems[0]?.gr?.cabang?.nama_cabang}. Barang tidak
              sesuai diserahkan kembali ke supplier.
            </DialogDescription>
          </DialogHeader>
          <div className="border rounded-md overflow-auto max-h-64">
            <Table>
              <TableHeader className="bg-muted/50">
                <TableRow className="h-9">
                  <TableHead className={HEAD}>GR / Part</TableHead>
                  <TableHead className={`text-right ${HEAD}`}>Belum diserahkan</TableHead>
                  <TableHead className={`w-24 text-center ${HEAD}`}>Qty</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {selectedItems.map((i) => (
                  <TableRow key={i.id} className="h-11">
                    <TableCell className="text-xs">
                      <span className="font-bold">{i.part_number}</span>{" "}
                      <span className="text-muted-foreground">· {i.gr?.gr_kode}</span>
                      <span className="block text-[10px] text-muted-foreground">
                        {ALASAN_LABEL[i.alasan_tidak_sesuai]}: {i.catatan_komplain}
                      </span>
                    </TableCell>
                    <TableCell className="text-right text-xs">{i.retur?.qty_perlu_serah}</TableCell>
                    <TableCell>
                      <Input
                        type="number"
                        min={1}
                        max={i.retur?.qty_perlu_serah}
                        value={serahQty[i.id] ?? 0}
                        onChange={(e) =>
                          setSerahQty((p) => ({
                            ...p,
                            [i.id]: Math.max(0, Math.min(parseInt(e.target.value) || 0, i.retur?.qty_perlu_serah || 0)),
                          }))
                        }
                        className="h-8 w-20 mx-auto text-center text-xs"
                      />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="space-y-1.5">
              <Label className="text-xs">Tanggal serah</Label>
              <DatePickerString value={rtTanggal} onChange={setRtTanggal} className="h-9" />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Penerima (supplier/kurir)</Label>
              <Input value={penerima} onChange={(e) => setPenerima(e.target.value)} className="h-9" />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">No. resi / referensi</Label>
              <Input value={noRef} onChange={(e) => setNoRef(e.target.value)} className="h-9" />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">Catatan</Label>
            <Textarea value={rtCatatan} onChange={(e) => setRtCatatan(e.target.value)} className="min-h-14 resize-none text-xs" />
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setSerahOpen(false)}>
              Batal
            </Button>
            <Button onClick={saveSerah} disabled={saving}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : "Simpan & Cetak"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!closeTarget} onOpenChange={(o) => !o && setCloseTarget(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Tutup retur {closeTarget?.part_number}</DialogTitle>
            <DialogDescription>
              {closeTarget?.retur?.qty_outstanding} {closeTarget?.satuan} yang menunggu kirim ulang dari{" "}
              {closeTarget?.gr?.gr_kode} dilepas. Qty ini kembali jadi sisa PR {closeTarget?.gr?.prs?.pr_kode} dan bisa
              diterima lewat GR biasa.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label className="text-xs">Alasan</Label>
            <Input
              value={closeNote}
              onChange={(e) => setCloseNote(e.target.value)}
              placeholder="mis. supplier tidak mengganti, qty PR dikurangi"
            />
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setCloseTarget(null)}>
              Batal
            </Button>
            <Button onClick={saveClose} disabled={saving || !closeNote.trim()}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : "Tutup Retur"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        destructive
        open={!!deleteDoc}
        onOpenChange={(open) => !open && setDeleteDoc(null)}
        title={`Hapus Surat Retur ${deleteDoc?.rt_kode ?? ""}?`}
        description="Barangnya kembali tercatat belum diserahkan ke supplier. Tidak ada perubahan stok."
        confirmText="Hapus"
        onConfirm={handleDeleteDoc}
      />
    </>
  );
}
