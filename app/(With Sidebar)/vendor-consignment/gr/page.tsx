"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { Plus, Loader2, PackageCheck, Eye, Trash2, Printer, CheckCircle2, MapPin, Pencil, RotateCcw, Undo2 } from "lucide-react";
import { toast } from "@/lib/toast";
import { createClient } from "@/lib/supabase/client";
import { Content } from "@/components/content";
import { isConsignmentManager } from "@/lib/vendor-consignment-roles";
import {
  type ActiveFilter,
  FilterField,
  FilterFields,
  FilterPanel,
  FilterRange,
  FilterRangeFields,
  filterOptionLabel,
  formatFilterDate,
  formatFilterRange,
} from "@/components/filter-panel";
import { MultiSelect } from "@/components/ui/multi-select";
import { DatePickerString } from "@/components/date-picker-string";
import { ListSearchInput } from "@/components/list-search-input";
import {
  ColumnOrderReset,
  ReorderableHeaderRow,
  ReorderableTableHead,
  type ReorderableColumn,
} from "@/components/reorderable-table-head";
import { StickyHeaderTable } from "@/components/sticky-header-table";
import { TablePaginationFooter } from "@/components/table-pagination-footer";
import { Skeleton } from "@/components/ui/skeleton";
import { useColumnOrder } from "@/hooks/use-column-order";
import { useUrlListState } from "@/hooks/use-url-list-state";
import { useUrlSearchInput } from "@/hooks/use-url-search-input";
import { sortRows } from "@/lib/client-sort";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { RowActionsMenu } from "@/components/row-actions-menu";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatDate, formatDateTime } from "@/lib/utils";
import { VendorPicker, type VendorOption } from "@/components/vendor-consignment/vendor-picker";
import {
  deleteConsignmentGr,
  getConsignmentGrList,
  getConsignmentLogs,
  resolveConsignmentGrComplaint,
} from "@/services/vendor-consignment-actions";
import { ALASAN_LABEL, returStatusLabel } from "@/lib/vendor-consignment-labels";
import { getSessionUser } from "@/lib/supabase/session-user";

// Harus sama dengan kolom yang dicari di `filtered`.
const GR_SEARCH_FIELDS = ["Kode GR", "Surat Jalan", "Kode PR", "Vendor"];

const KOMPLAIN_LABELS: Record<string, string> = {
  open: "Belum selesai",
  any: "Ada komplain",
  resolved: "Komplain selesai",
  none: "Tanpa komplain",
};

const GR_HEAD_CLASS = "text-[10px] font-black uppercase text-muted-foreground";

// Kolom sebelum "Aksi". Id kolom yang bisa di-sort = key di getGrSortValue.
const GR_COLUMNS = [
  { id: "gr_kode", label: "Kode GR", sortDirection: "asc", className: GR_HEAD_CLASS },
  { id: "gr_tanggal", label: "Tanggal", sortDirection: "desc", className: GR_HEAD_CLASS },
  { id: "pr", label: "PR", sortDirection: "asc", className: GR_HEAD_CLASS },
  { id: "vendor", label: "Vendor", sortDirection: "asc", className: GR_HEAD_CLASS },
  { id: "gudang", label: "Gudang", sortDirection: "asc", className: GR_HEAD_CLASS },
  { id: "no_surat_jalan", label: "Surat Jalan", sortDirection: "asc", className: GR_HEAD_CLASS },
  { id: "sesuai", label: "Sesuai / Kirim", className: `text-center ${GR_HEAD_CLASS}` },
] as const satisfies readonly ReorderableColumn[];
type GrColumnId = (typeof GR_COLUMNS)[number]["id"];

const getGrSortValue = (gr: any, key: string) => {
  if (key === "pr") return gr.prs?.pr_kode;
  if (key === "vendor") return gr.vendors?.vendor_name;
  if (key === "gudang") return gr.cabang?.nama_cabang;
  return gr[key];
};

type PartLike = { part_number?: string | null; part_name?: string | null };

export default function ConsignmentGrPage() {
  const supabase = createClient();
  const [loading, setLoading] = useState(true);
  const [rows, setRows] = useState<any[]>([]);
  const [canManage, setCanManage] = useState(false);
  const columnOrder = useColumnOrder("wms:table-column-order:vendor-consignment-gr", GR_COLUMNS);
  // Filter, sort & halaman disimpan di URL (hooks/use-url-list-state.ts).
  const urlState = useUrlListState();
  const debouncedSearch = urlState.get("search");
  const [searchQuery, setSearchQuery, resetSearchQuery] = useUrlSearchInput(
    debouncedSearch,
    (value) => urlState.set({ search: value }, { resetPage: true }),
  );
  const komplainFilter = urlState.get("komplain", "all");
  const setKomplainFilter = (v: string) =>
    urlState.set({ komplain: v === "all" ? "" : v }, { resetPage: true });
  const vendorFilters = urlState.list("vendor");
  const setVendorFilters = (v: string[]) =>
    urlState.set({ vendor: v }, { resetPage: true });
  const locationFilters = urlState.list("lokasi");
  const setLocationFilters = (v: string[]) =>
    urlState.set({ lokasi: v }, { resetPage: true });
  const barangFilter = urlState.get("barang");
  const [barangInput, setBarangInput, resetBarangInput] = useUrlSearchInput(
    barangFilter,
    (value) => urlState.set({ barang: value }, { resetPage: true }),
  );
  const dateFrom = urlState.get("dari");
  const setDateFrom = (v: string) =>
    urlState.set({ dari: v }, { resetPage: true });
  const dateTo = urlState.get("sampai");
  const setDateTo = (v: string) =>
    urlState.set({ sampai: v }, { resetPage: true });
  const sortOrder = urlState.get("sort", "");
  const setSortOrder = (v: string) => urlState.set({ sort: v });
  const page = urlState.getNumber("page", 1);
  const setPage = (p: number) => urlState.set({ page: p === 1 ? "" : p });
  const limit = urlState.getNumber("limit", 25);
  const setLimit = (n: number) => urlState.set({ limit: n === 25 ? "" : n });

  const [detailId, setDetailId] = useState<number | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<any | null>(null);
  const [resolveTarget, setResolveTarget] = useState<any | null>(null);
  const [resolveNote, setResolveNote] = useState("");
  const [resolving, setResolving] = useState(false);

  const [bastOpen, setBastOpen] = useState(false);
  const [bastVendor, setBastVendor] = useState<VendorOption | null>(null);
  const [bastBulan, setBastBulan] = useState(new Date().toISOString().slice(0, 7));

  const [logs, setLogs] = useState<any[]>([]);
  useEffect(() => {
    setLogs([]);
    if (!detailId) return;
    getConsignmentLogs("gr", detailId).then((res) => setLogs(res.data || []));
  }, [detailId]);

  const load = async () => {
    setLoading(true);
    const res = await getConsignmentGrList();
    if (res.error) toast.error(res.error);
    setRows(res.data || []);
    setLoading(false);
  };

  useEffect(() => {
    const init = async () => {
      const {
        data: { user },
      } = await getSessionUser(supabase);
      if (!user) return;
      const { data: roleRows } = await supabase.from("user_roles").select("roles(name)").eq("user_id", user.id);
      const roleNames = (roleRows || []).map((r: any) => r.roles?.name).filter(Boolean);
      setCanManage(isConsignmentManager(roleNames));
    };
    init();
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const hasOpenComplaint = (gr: any) =>
    (gr.vendor_consignment_gr_items || []).some((i: any) => i.resolution_status === "open");

  const hasComplaint = (gr: { vendor_consignment_gr_items?: { status: string }[] }) =>
    (gr.vendor_consignment_gr_items || []).some((i) => i.status === "komplain");

  const filtered = rows.filter((gr) => {
    if (komplainFilter === "open" && !hasOpenComplaint(gr)) return false;
    if (komplainFilter === "any" && !hasComplaint(gr)) return false;
    if (
      komplainFilter === "resolved" &&
      (!hasComplaint(gr) || hasOpenComplaint(gr))
    )
      return false;
    if (komplainFilter === "none" && hasComplaint(gr)) return false;
    if (
      vendorFilters.length > 0 &&
      !vendorFilters.includes(String(gr.vendor_id ?? ""))
    )
      return false;
    if (
      locationFilters.length > 0 &&
      !locationFilters.includes(String(gr.cabang_id ?? ""))
    )
      return false;
    const b = barangFilter.toLowerCase();
    if (
      b &&
      !(gr.vendor_consignment_gr_items || []).some(
        (i: PartLike | undefined) =>
          i?.part_number?.toLowerCase().includes(b) ||
          i?.part_name?.toLowerCase().includes(b),
      )
    )
      return false;
    const tanggal = (gr.gr_tanggal || "").slice(0, 10);
    if (dateFrom && tanggal < dateFrom) return false;
    if (dateTo && tanggal > dateTo) return false;
    const q = debouncedSearch.toLowerCase();
    if (!q) return true;
    return (
      gr.gr_kode?.toLowerCase().includes(q) ||
      gr.no_surat_jalan?.toLowerCase().includes(q) ||
      gr.prs?.pr_kode?.toLowerCase().includes(q) ||
      gr.vendors?.vendor_name?.toLowerCase().includes(q)
    );
  });

  const sorted = sortRows(filtered, sortOrder, getGrSortValue);
  const totalCount = sorted.length;
  const safePage = Math.min(page, Math.max(1, Math.ceil(totalCount / limit)));
  const pageRows = sorted.slice((safePage - 1) * limit, safePage * limit);

  const handleSortChange = (nextSort: string) => {
    setSortOrder(nextSort);
    setPage(1);
  };

  const detail = rows.find((r) => r.id === detailId) || null;

  const handleDelete = async () => {
    if (!deleteTarget) return;
    const res = await deleteConsignmentGr(deleteTarget.id);
    if (res.error) {
      toast.error(res.error);
      return;
    }
    toast.success("GR dihapus, stok konsinyasinya sudah dikurangi kembali.");
    load();
  };

  const handleResolve = async () => {
    if (!resolveTarget) return;
    setResolving(true);
    const res = await resolveConsignmentGrComplaint(resolveTarget.id, resolveNote);
    setResolving(false);
    if (res.error) return toast.error(res.error);
    toast.success("Komplain ditandai selesai.");
    setResolveTarget(null);
    setResolveNote("");
    load();
  };

  const resetFilters = () => {
    resetSearchQuery();
    resetBarangInput();
    urlState.reset();
  };

  // Opsi vendor & gudang diambil dari data yang sudah dimuat.
  const uniqueOptions = (pick: (gr: (typeof rows)[number]) => [unknown, unknown]) => {
    const map = new Map<string, string>();
    for (const gr of rows) {
      const [id, name] = pick(gr);
      if (id != null && name) map.set(String(id), String(name));
    }
    return [...map]
      .map(([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label));
  };
  const vendorOptions = uniqueOptions((gr) => [gr.vendor_id, gr.vendors?.vendor_name]);
  const locationOptions = uniqueOptions((gr) => [gr.cabang_id, gr.cabang?.nama_cabang]);
  const optionLabels = (
    options: { label: string; value: string }[],
    values: string[],
  ) => values.map((v) => filterOptionLabel(options, v)).join(", ");

  // Chip filter aktif di FilterPanel (tetap tampil walau panel tertutup).
  const activeFilters: ActiveFilter[] = [];
  if (KOMPLAIN_LABELS[komplainFilter])
    activeFilters.push({
      key: "komplain",
      label: "Komplain",
      value: KOMPLAIN_LABELS[komplainFilter],
      onRemove: () => setKomplainFilter("all"),
    });
  if (vendorFilters.length > 0)
    activeFilters.push({
      key: "vendor",
      label: "Vendor",
      value: optionLabels(vendorOptions, vendorFilters),
      onRemove: () => setVendorFilters([]),
    });
  if (locationFilters.length > 0)
    activeFilters.push({
      key: "lokasi",
      label: "Gudang",
      value: optionLabels(locationOptions, locationFilters),
      onRemove: () => setLocationFilters([]),
    });
  if (barangFilter)
    activeFilters.push({
      key: "barang",
      label: "Barang",
      value: barangFilter,
      onRemove: () => {
        resetBarangInput();
        urlState.set({ barang: "" }, { resetPage: true });
      },
    });
  if (dateFrom || dateTo)
    activeFilters.push({
      key: "tanggal",
      label: "Tanggal",
      value: formatFilterRange(dateFrom, dateTo, formatFilterDate),
      onRemove: () => urlState.set({ dari: "", sampai: "" }, { resetPage: true }),
    });

  // Satu sel per id kolom; urutannya diatur useColumnOrder.
  const renderCell = (gr: any, id: GrColumnId) => {
    const items = gr.vendor_consignment_gr_items || [];
    const terima = items.reduce((a: number, i: any) => a + i.qty_terima, 0);
    const kirim = items.reduce((a: number, i: any) => a + i.qty_kirim, 0);

    switch (id) {
      case "gr_kode":
        return (
          <TableCell className="font-bold text-xs">
            {gr.gr_kode}
            {(gr.vendor_consignment_gr_items || []).some((i: any) => i.retur_of_item_id) && (
              <Badge variant="outline" className="ml-1.5 text-[9px] font-bold border-blue-300 text-blue-700 dark:text-blue-300">
                Kirim ulang
              </Badge>
            )}
            {hasOpenComplaint(gr) && (
              <Badge variant="destructive" className="ml-1.5 text-[9px] font-bold">
                {(gr.vendor_consignment_gr_items || []).some((i: any) => i.resolution_status === "open" && i.qty_kirim > i.qty_terima)
                  ? "Retur"
                  : "Komplain"}
              </Badge>
            )}
          </TableCell>
        );
      case "gr_tanggal":
        return (
          <TableCell className="text-xs whitespace-nowrap">{formatDate(gr.gr_tanggal)}</TableCell>
        );
      case "pr":
        return (
          <TableCell className="text-xs">
            <Link href={`/pr/${gr.pr_id}`} className="hover:underline">
              {gr.prs?.pr_kode || "-"}
            </Link>
          </TableCell>
        );
      case "vendor":
        return (
          <TableCell className="text-xs">{gr.vendors?.vendor_name || "-"}</TableCell>
        );
      case "gudang":
        return (
          <TableCell className="text-xs">{gr.cabang?.nama_cabang || "-"}</TableCell>
        );
      case "no_surat_jalan":
        return (
          <TableCell className="text-xs">{gr.no_surat_jalan}</TableCell>
        );
      case "sesuai":
        return (
          <TableCell className="text-center text-xs font-bold">
            {terima} / {kirim}
          </TableCell>
        );
    }
  };

  return (
    <>
      <Content>
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 bg-primary rounded flex items-center justify-center shadow-sm text-primary-foreground">
              <PackageCheck className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-xl font-bold text-foreground tracking-tight uppercase">GR Konsinyasi</h1>
              <p className="text-[10px] text-muted-foreground font-bold uppercase mt-1">
                Penerimaan barang titipan supplier di WH HO / Branch
              </p>
            </div>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" className="h-9 gap-2 text-xs font-bold uppercase" onClick={() => setBastOpen(true)}>
              <Printer className="h-4 w-4" /> BAST Bulanan
            </Button>
            <Link href="/vendor-consignment/gr/create">
              <Button className="h-9 gap-2 text-xs font-bold uppercase">
                <Plus className="h-4 w-4" /> Terima Barang
              </Button>
            </Link>
          </div>
        </div>
      </Content>

      <Content>
        <div className="space-y-3">
          <ListSearchInput
            placeholder="Cari kode GR, PR, surat jalan, vendor..."
            value={searchQuery}
            onChange={setSearchQuery}
            searchableFields={GR_SEARCH_FIELDS}
          />

          <FilterPanel activeFilters={activeFilters} onReset={resetFilters}>
            <FilterFields>
              <FilterField label="Komplain">
                <Select value={komplainFilter} onValueChange={setKomplainFilter}>
                  <SelectTrigger className="h-9 border-input bg-background text-xs font-semibold text-foreground">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Semua GR</SelectItem>
                    <SelectItem value="open">Komplain belum selesai</SelectItem>
                    <SelectItem value="any">Ada komplain</SelectItem>
                    <SelectItem value="resolved">Komplain sudah selesai</SelectItem>
                    <SelectItem value="none">Tanpa komplain</SelectItem>
                  </SelectContent>
                </Select>
              </FilterField>
              <FilterField label="Vendor">
                <MultiSelect
                  placeholder="Semua Vendor"
                  searchable
                  selected={vendorFilters}
                  onChange={setVendorFilters}
                  options={vendorOptions}
                />
              </FilterField>
              <FilterField label="Gudang">
                <MultiSelect
                  placeholder="Semua Gudang"
                  icon={<MapPin className="h-3 w-3 text-muted-foreground" />}
                  searchable
                  selected={locationFilters}
                  onChange={setLocationFilters}
                  options={locationOptions}
                />
              </FilterField>
              <FilterField label="Barang">
                <Input
                  placeholder="Part number / nama"
                  value={barangInput}
                  onChange={(e) => setBarangInput(e.target.value)}
                  className="h-9 text-xs font-medium"
                />
              </FilterField>
            </FilterFields>

            <FilterRangeFields>
              <FilterField label="Tanggal GR">
                <FilterRange
                  from={
                    <DatePickerString
                      value={dateFrom}
                      onChange={setDateFrom}
                      placeholder="Dari"
                      className="h-9 w-full text-xs font-medium"
                    />
                  }
                  to={
                    <DatePickerString
                      value={dateTo}
                      onChange={setDateTo}
                      placeholder="Sampai"
                      className="h-9 w-full text-xs font-medium"
                    />
                  }
                />
              </FilterField>
            </FilterRangeFields>
          </FilterPanel>
        </div>
      </Content>

      <Content>
        {columnOrder.isCustomOrder && (
          <ColumnOrderReset onReset={columnOrder.resetOrder} />
        )}
        <StickyHeaderTable
          className="min-w-[1100px]"
          containerClassName="rounded-md border"
          header={
            <ReorderableHeaderRow
              order={columnOrder.order}
              onMove={columnOrder.moveColumn}
              className="hover:bg-transparent h-10"
            >
              {columnOrder.orderedColumns.map((column) => (
                <ReorderableTableHead
                  key={column.id}
                  column={column}
                  sort={{ currentSort: sortOrder, onSort: handleSortChange }}
                />
              ))}
              <TableHead className="w-20 text-right pr-4 text-[10px] font-black uppercase text-muted-foreground">
                Aksi
              </TableHead>
            </ReorderableHeaderRow>
          }
        >
          <TableBody>
            {loading ? (
              Array.from({ length: Math.min(limit, 25) }, (_, i) => (
                <TableRow key={i}>
                  <TableCell colSpan={8}>
                    <Skeleton className="h-8 w-full" />
                  </TableCell>
                </TableRow>
              ))
            ) : pageRows.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={8}
                  className="h-40 text-center text-muted-foreground/40 font-bold uppercase tracking-widest text-[11px]"
                >
                  {activeFilters.length > 0 || debouncedSearch
                    ? "Tidak ada data yang sesuai filter"
                    : "Belum ada GR Konsinyasi"}
                </TableCell>
              </TableRow>
            ) : (
              pageRows.map((gr) => (
                <TableRow key={gr.id}>
                  {columnOrder.order.map((id) => (
                    <React.Fragment key={id}>{renderCell(gr, id)}</React.Fragment>
                  ))}
                  <TableCell className="text-right pr-4">
                    <RowActionsMenu>
                      <DropdownMenuItem
                        onSelect={() => setDetailId(gr.id)}
                      >
                        <Eye className="mr-2 h-4 w-4" /> Lihat Detail
                      </DropdownMenuItem>
                      {canManage && (
                        <DropdownMenuItem asChild>
                          <Link href={`/vendor-consignment/gr/${gr.id}/edit`}>
                            <Pencil className="mr-2 h-4 w-4" /> Edit
                          </Link>
                        </DropdownMenuItem>
                      )}
                      {hasOpenComplaint(gr) && (
                        <DropdownMenuItem asChild>
                          <Link href={`/vendor-consignment/retur?search=${encodeURIComponent(gr.gr_kode)}`}>
                            <Undo2 className="mr-2 h-4 w-4" /> Lihat Retur
                          </Link>
                        </DropdownMenuItem>
                      )}
                      {canManage && (
                        <DropdownMenuItem
                          className="text-destructive focus:text-destructive"
                          onSelect={() => setDeleteTarget(gr)}
                        >
                          <Trash2 className="mr-2 h-4 w-4" /> Hapus
                        </DropdownMenuItem>
                      )}
                    </RowActionsMenu>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </StickyHeaderTable>

        <TablePaginationFooter
          currentPage={safePage}
          totalItems={totalCount}
          limit={limit}
          itemLabel="GR"
          onPageChange={setPage}
          onLimitChange={(val) => {
            setLimit(parseInt(val));
            setPage(1);
          }}
          className="mt-6"
        />
      </Content>

      <Dialog open={!!detail} onOpenChange={(o) => !o && setDetailId(null)}>
        <DialogContent className="sm:max-w-4xl">
          <DialogHeader>
            <DialogTitle>{detail?.gr_kode}</DialogTitle>
            <DialogDescription>
              PR {detail?.prs?.pr_kode} · {detail?.vendors?.vendor_name} · {detail?.cabang?.nama_cabang} · SJ{" "}
              {detail?.no_surat_jalan}
              {detail?.catatan ? ` · ${detail.catatan}` : ""}
            </DialogDescription>
          </DialogHeader>
          <div className="border rounded-lg overflow-auto max-h-[55vh]">
            <Table>
              <TableHeader className="bg-muted/50">
                <TableRow className="h-9">
                  <TableHead className="text-[10px] font-black uppercase text-muted-foreground">Part</TableHead>
                  <TableHead className="text-right text-[10px] font-black uppercase text-muted-foreground">Kirim</TableHead>
                  <TableHead className="text-right text-[10px] font-black uppercase text-muted-foreground">Sesuai</TableHead>
                  <TableHead className="text-right text-[10px] font-black uppercase text-muted-foreground">Tdk Sesuai</TableHead>
                  <TableHead className="text-[10px] font-black uppercase text-muted-foreground">Komplain / Retur</TableHead>
                  <TableHead className="w-36" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {(detail?.vendor_consignment_gr_items || []).map((i: any) => {
                  const tidak = i.qty_kirim - i.qty_terima;
                  const st = returStatusLabel(i.retur);
                  return (
                    <TableRow key={i.id} className="h-12 align-top">
                      <TableCell>
                        <code className="block text-xs font-bold">{i.part_number}</code>
                        <span className="block text-[10px] text-muted-foreground">{i.part_name}</span>
                        {i.retur_of_gr_kode && (
                          <span className="mt-0.5 flex items-center gap-1 text-[10px] font-semibold text-blue-700 dark:text-blue-300">
                            <RotateCcw className="h-3 w-3" /> Kirim ulang retur {i.retur_of_gr_kode}
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="text-right text-xs">
                        {i.qty_kirim} {i.satuan}
                      </TableCell>
                      <TableCell className="text-right text-xs font-bold">{i.qty_terima}</TableCell>
                      <TableCell className={`text-right text-xs font-bold ${tidak > 0 ? "text-destructive" : "text-muted-foreground"}`}>
                        {tidak}
                      </TableCell>
                      <TableCell className="text-xs max-w-72">
                        {i.status === "komplain" ? (
                          <div className="space-y-1">
                            <p>
                              {i.alasan_tidak_sesuai && (
                                <span className="font-semibold">{ALASAN_LABEL[i.alasan_tidak_sesuai] || i.alasan_tidak_sesuai}: </span>
                              )}
                              {i.catatan_komplain}
                            </p>
                            {tidak > 0 && i.retur && (
                              <>
                                <Badge variant="outline" className={`text-[9px] font-bold border-0 ${st.tone}`}>
                                  {st.label}
                                </Badge>
                                <p className="text-[10px] text-muted-foreground">
                                  Diserahkan {i.retur.qty_diserahkan}
                                  {(i.serah_list || []).length > 0 && ` (${i.serah_list.map((x: any) => x.rt_kode).join(", ")})`}
                                  {" · "}Kirim ulang {i.retur.qty_kirim_ulang}
                                  {(i.kirim_ulang_list || []).length > 0 &&
                                    ` (${i.kirim_ulang_list.map((x: any) => x.gr_kode).join(", ")})`}
                                  {i.retur.qty_ditutup > 0 && ` · Ditutup ${i.retur.qty_ditutup}`}
                                  {i.retur.qty_outstanding > 0 && ` · Sisa ${i.retur.qty_outstanding}`}
                                </p>
                              </>
                            )}
                            {i.catatan_resolusi && (
                              <p className="text-[10px] text-green-700">Catatan selesai: {i.catatan_resolusi}</p>
                            )}
                          </div>
                        ) : (
                          <span className="text-muted-foreground">-</span>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        {i.resolution_status === "open" && tidak === 0 && (
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-7 gap-1 text-[10px]"
                            onClick={() => setResolveTarget(i)}
                          >
                            <CheckCircle2 className="h-3 w-3" /> Tandai Selesai
                          </Button>
                        )}
                        {tidak > 0 && i.retur && !i.retur.tuntas && (
                          <Link href={`/vendor-consignment/retur?search=${encodeURIComponent(detail?.gr_kode || "")}`}>
                            <Button variant="outline" size="sm" className="h-7 gap-1 text-[10px]">
                              <Undo2 className="h-3 w-3" /> Proses Retur
                            </Button>
                          </Link>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
          {logs.length > 0 && (
            <div className="space-y-1">
              <p className="text-[10px] font-black uppercase text-muted-foreground">Riwayat edit</p>
              <ul className="max-h-32 overflow-auto space-y-1 text-[11px]">
                {logs.map((l) => (
                  <li key={l.id}>
                    <span className="text-muted-foreground">{formatDateTime(l.created_at)} · {l.user_nama || "-"}:</span>{" "}
                    {l.summary}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={!!resolveTarget} onOpenChange={(o) => !o && setResolveTarget(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Selesaikan komplain {resolveTarget?.part_number}</DialogTitle>
            <DialogDescription>{resolveTarget?.catatan_komplain}</DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label className="text-xs">Catatan penyelesaian</Label>
            <Input
              value={resolveNote}
              onChange={(e) => setResolveNote(e.target.value)}
              placeholder="mis. sudah diretur, diganti lewat GR-xxxx"
            />
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setResolveTarget(null)}>
              Batal
            </Button>
            <Button onClick={handleResolve} disabled={resolving}>
              {resolving ? <Loader2 className="h-4 w-4 animate-spin" /> : "Simpan"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={bastOpen} onOpenChange={setBastOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>BAST Serah Terima Bulanan</DialogTitle>
            <DialogDescription>
              Rekap barang konsinyasi yang diterima dalam satu bulan, ditandatangani GMI & supplier.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label className="text-xs">Vendor</Label>
              <VendorPicker value={bastVendor} onChange={setBastVendor} />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Bulan</Label>
              <Input type="month" value={bastBulan} onChange={(e) => setBastBulan(e.target.value)} />
            </div>
          </div>
          <DialogFooter>
            <Button
              disabled={!bastVendor || !bastBulan}
              onClick={() =>
                window.open(`/vendor-consignment/gr/bast?vendor=${bastVendor!.id}&bulan=${bastBulan}`, "_blank")
              }
            >
              <Printer className="h-4 w-4" /> Cetak
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        destructive
        open={!!deleteTarget}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title={`Hapus GR ${deleteTarget?.gr_kode ?? ""}?`}
        description="Stok konsinyasi yang masuk lewat GR ini akan dikurangi kembali. Ditolak kalau barangnya sudah ditransfer/dipakai, returnya sudah dikirim ulang, atau sudah diserahkan lewat Surat Retur. Tindakan ini tidak bisa dibatalkan."
        confirmText="Hapus"
        onConfirm={handleDelete}
      />
    </>
  );
}
