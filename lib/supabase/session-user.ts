import type { SupabaseClient, User } from "@supabase/supabase-js";

/**
 * User sesi saat ini untuk komponen CLIENT, dibaca dari sesi lokal (cookie)
 * tanpa request ke server auth. `auth.getUser()` selalu bolak-balik ke
 * Supabase VPS, padahal di halaman client user hanya dipakai untuk keputusan
 * tampilan (role, tombol, isian default).
 *
 * Keamanan TIDAK bergantung pada ini: data tetap dilindungi RLS/JWT di
 * Supabase, server action tetap memverifikasi lewat getUser(), dan sesi
 * divalidasi ke server auth oleh layout (With Sidebar) + proxy.
 *
 * Bentuk hasilnya sama dengan `auth.getUser()` supaya bisa langsung dipakai
 * sebagai pengganti: `const { data: { user } } = await getSessionUser(supabase)`.
 */
export async function getSessionUser(
  supabase: SupabaseClient,
): Promise<{ data: { user: User | null }; error: null }> {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  return { data: { user: session?.user ?? null }, error: null };
}
