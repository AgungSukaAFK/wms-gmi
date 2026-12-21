"use client";

// Edit No MR (moderator), untuk MR biasa dan Scheduled MR. Kode baru dicek unik
// di server; dokumen lain mengikuti otomatis karena terhubung lewat id. Referensi
// teks (riwayat stok bypass, notifikasi) disinkronkan RPC rename_mr_kode.

import React, { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Hash, Info, Loader2 } from "lucide-react";
import { toast } from "@/lib/toast";
import { renameMrKode } from "@/services/mr-bulk-actions";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mrId: number;
  currentKode: string;
  onSaved: (newKode: string) => void;
}

export function EditMrKodeDialog({ open, onOpenChange, mrId, currentKode, onSaved }: Props) {
  // State tidak di-reset di sini: parent me-mount dialog ini hanya saat dibuka.
  const [kode, setKode] = useState(currentKode);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);

  const trimmed = kode.trim();
  const unchanged = trimmed === currentKode;
  const canSave = !saving && !!trimmed && !unchanged && !!reason.trim();

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    try {
      const res = await renameMrKode(mrId, trimmed, reason);
      if ("error" in res) {
        toast.error(res.error);
        return;
      }
      toast.success(`No MR diubah: ${currentKode} → ${res.new_kode}`);
      onSaved(res.new_kode);
      onOpenChange(false);
    } catch (err: any) {
      toast.error(err?.message || "Terjadi kesalahan sistem");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !saving && onOpenChange(o)}>
      <DialogContent className="sm:max-w-md p-0 rounded-xl border-border shadow-2xl overflow-hidden">
        <DialogHeader className="p-5 bg-primary/5 border-b border-primary/20">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 bg-primary rounded-xl flex items-center justify-center shadow-sm shrink-0">
              <Hash className="h-5 w-5 text-primary-foreground" />
            </div>
            <div>
              <DialogTitle className="text-lg font-bold tracking-tight">Edit No MR</DialogTitle>
              <DialogDescription className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider mt-0.5">
                {currentKode}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <form
          className="p-5 space-y-4 bg-background"
          onSubmit={(e) => {
            e.preventDefault();
            handleSave();
          }}
        >
          <div className="flex items-start gap-2 rounded-lg border border-border bg-muted/40 p-3 text-[11px] font-medium text-foreground">
            <Info className="h-3.5 w-3.5 shrink-0 mt-0.5" />
            <span>
              PR, share stock, delivery, dan dokumen lain yang terhubung ke MR ini ikut memakai nomor baru.
              Qty, stok, status, dan approval tidak berubah. Perubahan tercatat di riwayat moderator.
            </span>
          </div>
          <div className="space-y-1.5">
            <Label className="text-[10px] font-bold uppercase tracking-widest">No MR baru</Label>
            <Input
              autoFocus
              value={kode}
              onChange={(e) => setKode(e.target.value)}
              maxLength={100}
              disabled={saving}
            />
            {unchanged && trimmed && (
              <p className="text-[10px] text-muted-foreground">Masih sama dengan nomor sekarang.</p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label className="text-[10px] font-bold uppercase tracking-widest">Alasan (wajib)</Label>
            <Textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Contoh: salah ketik nomor MR"
              className="min-h-16 text-xs"
              disabled={saving}
            />
          </div>
          <button type="submit" hidden />
        </form>

        <DialogFooter className="p-5 bg-muted/30 border-t border-border gap-2 sm:flex-row">
          <Button
            variant="ghost"
            className="flex-1 h-10 font-semibold text-sm"
            onClick={() => onOpenChange(false)}
            disabled={saving}
          >
            Batal
          </Button>
          <Button className="flex-1 h-10 font-bold text-sm gap-2" onClick={handleSave} disabled={!canSave}>
            {saving ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Menyimpan...
              </>
            ) : (
              "Simpan No MR"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
