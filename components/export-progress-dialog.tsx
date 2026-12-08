"use client";

// Dialog progress export Excel: tahap yang sedang jalan, progress bar,
// jumlah baris, waktu berjalan, estimasi sisa waktu, dan tombol batal.
// Tidak bisa ditutup dengan klik luar / Esc supaya export tidak terputus
// tanpa sengaja; tutupnya lewat tombol Batalkan.

import { useEffect, useState } from "react";
import { Database, FileSpreadsheet, Loader2, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

export type ExportPhase = "counting" | "fetching" | "building";

export type ExportProgressState = {
  phase: ExportPhase;
  loaded: number;
  total: number;
  /** Date.now() saat export dimulai. */
  startedAt: number;
  /** Date.now() saat tahap fetching dimulai (dasar estimasi sisa waktu). */
  fetchStartedAt?: number;
};

const STEPS: { phase: ExportPhase; label: string; icon: typeof Search }[] = [
  { phase: "counting", label: "Menghitung data", icon: Search },
  { phase: "fetching", label: "Mengambil data", icon: Database },
  { phase: "building", label: "Menyusun file Excel", icon: FileSpreadsheet },
];

function formatDuration(ms: number) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return m > 0 ? `${m} mnt ${s} dtk` : `${s} dtk`;
}

export function ExportProgressDialog({
  progress,
  title = "Export Excel",
  onCancel,
}: {
  /** null = dialog tertutup. */
  progress: ExportProgressState | null;
  title?: string;
  onCancel: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!progress) return;
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [progress]);

  const open = progress !== null;
  const phase = progress?.phase ?? "counting";
  const loaded = progress?.loaded ?? 0;
  const total = progress?.total ?? 0;
  const elapsed = progress ? now - progress.startedAt : 0;

  // Porsi bar: ambil data 0-90%, susun file 90-100%.
  const fetchRatio = total > 0 ? Math.min(1, loaded / total) : 0;
  const percent =
    phase === "counting"
      ? 0
      : phase === "fetching"
        ? Math.round(fetchRatio * 90)
        : 95;

  let eta: string | null = null;
  if (phase === "fetching" && progress?.fetchStartedAt && loaded > 0 && total > loaded) {
    const spent = now - progress.fetchStartedAt;
    const perRow = spent / loaded;
    // + perkiraan kasar waktu menyusun file (~10% waktu ambil data).
    eta = formatDuration(perRow * (total - loaded) + spent * 0.1);
  }

  const activeIndex = STEPS.findIndex((s) => s.phase === phase);

  return (
    <Dialog open={open}>
      <DialogContent
        showCloseButton={false}
        onEscapeKeyDown={(e) => e.preventDefault()}
        onPointerDownOutside={(e) => e.preventDefault()}
        onInteractOutside={(e) => e.preventDefault()}
        className="sm:max-w-md"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Loader2 className="h-5 w-5 animate-spin text-primary" />
            {title}
          </DialogTitle>
          <DialogDescription>
            Jangan tutup atau pindah halaman sampai file terunduh.
          </DialogDescription>
        </DialogHeader>

        <ol className="space-y-2">
          {STEPS.map((step, i) => {
            const Icon = step.icon;
            const done = i < activeIndex;
            const active = i === activeIndex;
            return (
              <li
                key={step.phase}
                className={cn(
                  "flex items-center gap-2 text-sm",
                  done && "text-muted-foreground line-through",
                  !done && !active && "text-muted-foreground/60",
                  active && "font-semibold text-foreground",
                )}
              >
                {active ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Icon className="h-4 w-4" />
                )}
                {step.label}
                {step.phase === "fetching" && total > 0 && (active || done) && (
                  <span className="ml-auto tabular-nums text-xs font-normal">
                    {loaded.toLocaleString("id-ID")} / {total.toLocaleString("id-ID")} baris
                  </span>
                )}
              </li>
            );
          })}
        </ol>

        <div className="space-y-1.5">
          <div
            className="h-2.5 w-full overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
          >
            <div
              className={cn(
                "h-full rounded-full bg-primary transition-[width] duration-300",
                phase === "counting" && "w-1/4 animate-pulse",
              )}
              style={phase === "counting" ? undefined : { width: `${percent}%` }}
            />
          </div>
          <div className="flex justify-between text-xs tabular-nums text-muted-foreground">
            <span>
              {phase === "counting" ? "Menyiapkan..." : `${percent}%`} · berjalan{" "}
              {formatDuration(elapsed)}
            </span>
            {eta && <span>Sisa ± {eta}</span>}
            {phase === "building" && <span>Hampir selesai...</span>}
          </div>
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            onClick={onCancel}
            disabled={phase === "building"}
          >
            Batalkan
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
