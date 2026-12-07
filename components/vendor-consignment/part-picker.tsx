"use client";

import React, { useEffect, useState } from "react";
import { ChevronsUpDown, Search, Loader2 } from "lucide-react";
import { useDebounce } from "use-debounce";
import { createClient } from "@/lib/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { orIlikePattern } from "@/lib/supabase/search-filter";

export type PartOption = { id: number; part_number: string; part_name: string; part_satuan: string };

// Picker master barang dengan pencarian ke server.
export function PartPicker({
  value,
  onChange,
  placeholder = "Pilih part...",
  className,
}: {
  value: PartOption | null;
  onChange: (part: PartOption | null) => void;
  placeholder?: string;
  className?: string;
}) {
  const supabase = createClient();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [debounced] = useDebounce(search, 300);
  const [options, setOptions] = useState<PartOption[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    const run = async () => {
      setLoading(true);
      const keyword = debounced.trim();
      let q = supabase
        .from("barang")
        .select("id, part_number, part_name, part_satuan")
        .is("deleted_at", null)
        .order("part_name")
        .limit(20);
      if (keyword)
        q = q.or(`part_number.ilike.${orIlikePattern(keyword)},part_name.ilike.${orIlikePattern(keyword)}`);
      const { data } = await q;
      setOptions((data || []) as PartOption[]);
      setLoading(false);
    };
    run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, debounced]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          className={`w-full justify-between font-semibold ${className ?? "h-10 text-sm"}`}
        >
          <span className="truncate">{value ? `${value.part_number} · ${value.part_name}` : placeholder}</span>
          <ChevronsUpDown className="h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[calc(100vw-2rem)] max-w-96 p-0" align="start">
        <div className="p-2 border-b bg-muted/40">
          <div className="relative">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              placeholder="Cari part number / nama..."
              className="pl-8 h-8 text-xs"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              autoFocus
            />
          </div>
        </div>
        <div className="max-h-72 overflow-y-auto p-1">
          {loading ? (
            <div className="p-4 flex justify-center">
              <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
            </div>
          ) : options.length === 0 ? (
            <div className="p-6 text-center text-xs text-muted-foreground italic">Part tidak ditemukan.</div>
          ) : (
            options.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => {
                  onChange(p);
                  setOpen(false);
                  setSearch("");
                }}
                className="w-full text-left p-2 hover:bg-muted rounded-md"
              >
                <code className="block text-xs font-bold">{p.part_number}</code>
                <span className="block text-[11px] text-muted-foreground">
                  {p.part_name} · {p.part_satuan}
                </span>
              </button>
            ))
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
