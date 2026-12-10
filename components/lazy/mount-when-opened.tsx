"use client";

import { useState, type ReactNode } from "react";

/**
 * Render `children` baru setelah `open` pertama kali bernilai true, lalu
 * tetap ter-mount (animasi tutup & state internal tetap normal).
 *
 * Dipakai bersama `next/dynamic` untuk sheet/dialog besar di halaman list:
 * kode komponennya baru diunduh saat user pertama kali membukanya, tidak
 * ikut membebani bundle awal halaman.
 */
export function MountWhenOpened({
  open,
  children,
}: {
  open: boolean;
  children: ReactNode;
}) {
  const [opened, setOpened] = useState(open);
  // Pola "menyimpan info dari render sebelumnya" (aman di React):
  // latch ke true begitu open pernah true.
  if (open && !opened) setOpened(true);
  return opened || open ? <>{children}</> : null;
}
