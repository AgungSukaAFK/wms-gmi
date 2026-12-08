"use client";

import React, { useEffect, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import { AlertCircle, Eye, EyeOff, FileSignature, Loader2 } from "lucide-react";
import { toast } from "@/lib/toast";
import { formatDate } from "@/lib/utils";
import {
  getUserSignaturesForModerator,
  resetSignaturePasswordByModerator,
} from "@/services/signature-actions";
import type { UserSignature } from "@/type";

const MIN_LENGTH = 4;

interface Props {
  user: { id: string; nama: string } | null;
  onOpenChange: (open: boolean) => void;
}

/**
 * Moderator: reset password tanda tangan milik user lain.
 * Tiap tanda tangan punya password sendiri, jadi moderator memilih
 * tanda tangan mana saja yang direset.
 */
export function ResetSignaturePasswordDialog({ user, onOpenChange }: Props) {
  return (
    <Dialog open={!!user} onOpenChange={(v) => !v && onOpenChange(false)}>
      {user && (
        // key: state form selalu fresh tiap ganti user.
        <DialogBody key={user.id} user={user} onOpenChange={onOpenChange} />
      )}
    </Dialog>
  );
}

function DialogBody({
  user,
  onOpenChange,
}: {
  user: { id: string; nama: string };
  onOpenChange: (open: boolean) => void;
}) {
  const [signatures, setSignatures] = useState<UserSignature[]>([]);
  const [failedAttempts, setFailedAttempts] = useState(0);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getUserSignaturesForModerator(user.id).then((res) => {
      if (cancelled) return;
      setIsLoading(false);
      if (res.error) {
        toast.error("Gagal memuat tanda tangan: " + res.error);
        return;
      }
      const list = (res.data || []) as UserSignature[];
      setSignatures(list);
      setFailedAttempts(res.failedAttempts ?? 0);
      // Default: kalau cuma satu, langsung terpilih.
      if (list.length === 1) setSelectedIds([list[0].id]);
    });

    return () => {
      cancelled = true;
    };
  }, [user.id]);

  const allSelected =
    signatures.length > 0 && selectedIds.length === signatures.length;

  const toggleOne = (id: string, checked: boolean) => {
    setSelectedIds((prev) =>
      checked ? [...prev, id] : prev.filter((x) => x !== id),
    );
  };

  const handleSubmit = async () => {
    if (selectedIds.length === 0) {
      toast.error("Pilih minimal satu tanda tangan.");
      return;
    }
    if (newPassword.length < MIN_LENGTH) {
      toast.error(`Password minimal ${MIN_LENGTH} karakter.`);
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error("Password dan konfirmasi tidak cocok.");
      return;
    }

    setIsSubmitting(true);
    const result = await resetSignaturePasswordByModerator({
      userId: user.id,
      signatureIds: selectedIds,
      newPassword,
    });
    setIsSubmitting(false);

    if (result.success) {
      toast.success(
        `Password ${result.count} tanda tangan milik ${user.nama} berhasil direset.`,
      );
      onOpenChange(false);
    } else {
      toast.error("Gagal reset password tanda tangan: " + result.error);
    }
  };

  return (
      <DialogContent
        className="sm:max-w-lg"
        onInteractOutside={(e) => isSubmitting && e.preventDefault()}
        onEscapeKeyDown={(e) => isSubmitting && e.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>Reset Password Tanda Tangan</DialogTitle>
          <DialogDescription>
            Set password tanda tangan baru untuk{" "}
            <strong>{user.nama}</strong>. Gambar & nama tanda tangan tidak
            berubah.
          </DialogDescription>
        </DialogHeader>

        {isLoading ? (
          <div className="flex h-32 items-center justify-center">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : signatures.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-8 text-center">
            <FileSignature className="h-8 w-8 text-muted-foreground/40" />
            <p className="text-sm text-muted-foreground">
              User ini belum punya tanda tangan.
            </p>
          </div>
        ) : (
          <div className="grid gap-4 py-2">
            {failedAttempts > 0 && (
              <div className="flex gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs">
                <AlertCircle className="h-4 w-4 shrink-0 text-warning" />
                <span>
                  User ini sudah salah memasukkan password tanda tangan{" "}
                  <strong>{failedAttempts}x</strong>. Counter akan di-reset ke
                  0. Jika akunnya terkunci (nonaktif), gunakan aksi{" "}
                  <strong>Buka Akses</strong>.
                </span>
              </div>
            )}

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label className="text-sm font-semibold">Pilih Tanda Tangan</Label>
                {signatures.length > 1 && (
                  <button
                    type="button"
                    className="text-xs font-semibold text-primary hover:underline"
                    onClick={() =>
                      setSelectedIds(allSelected ? [] : signatures.map((s) => s.id))
                    }
                  >
                    {allSelected ? "Batal pilih semua" : "Pilih semua"}
                  </button>
                )}
              </div>
              <div className="max-h-64 space-y-2 overflow-y-auto pr-1">
                {signatures.map((sig) => {
                  const checked = selectedIds.includes(sig.id);
                  return (
                    <label
                      key={sig.id}
                      className={`flex cursor-pointer items-center gap-3 rounded-md border p-2 transition-colors ${
                        checked
                          ? "border-primary bg-primary/5"
                          : "border-border hover:bg-muted/40"
                      }`}
                    >
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(v) => toggleOne(sig.id, v === true)}
                      />
                      <div className="flex h-12 w-20 shrink-0 items-center justify-center rounded border border-border bg-background p-1">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={sig.image_url}
                          alt={sig.label}
                          className="max-h-full max-w-full object-contain"
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-semibold">
                          {sig.label}
                        </p>
                        <p className="text-[10px] text-muted-foreground">
                          Dibuat {formatDate(sig.created_at)}
                        </p>
                      </div>
                      {sig.is_hidden && (
                        <Badge variant="secondary" className="text-[10px]">
                          Tersembunyi
                        </Badge>
                      )}
                    </label>
                  );
                })}
              </div>
            </div>

            <div className="space-y-2">
              <Label className="text-sm font-semibold">
                Password Tanda Tangan Baru
              </Label>
              <div className="relative">
                <Input
                  type={showPassword ? "text" : "password"}
                  placeholder={`Minimal ${MIN_LENGTH} karakter`}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className="pr-10 text-sm"
                  autoComplete="new-password"
                />
                <button
                  type="button"
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  onClick={() => setShowPassword((v) => !v)}
                >
                  {showPassword ? (
                    <EyeOff className="h-4 w-4" />
                  ) : (
                    <Eye className="h-4 w-4" />
                  )}
                </button>
              </div>
            </div>
            <div className="space-y-2">
              <Label className="text-sm font-semibold">Konfirmasi Password</Label>
              <Input
                type={showPassword ? "text" : "password"}
                placeholder="Ulangi password baru"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !isSubmitting) handleSubmit();
                }}
                className="text-sm"
                autoComplete="new-password"
              />
            </div>
          </div>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={isSubmitting}
          >
            Batal
          </Button>
          {signatures.length > 0 && (
            <Button
              onClick={handleSubmit}
              disabled={isSubmitting || selectedIds.length === 0}
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Mereset...
                </>
              ) : (
                `Reset Password (${selectedIds.length})`
              )}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
  );
}
