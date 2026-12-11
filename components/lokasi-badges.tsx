import { Building2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

/** Satu badge per lokasi/gudang (dipakai di tabel list RI & PO). */
export function LokasiBadges({
  names,
  className,
}: {
  names: string[];
  className?: string;
}) {
  if (names.length === 0) return <span className="text-xs text-muted-foreground">-</span>;
  return (
    <div className={cn("flex flex-col items-start gap-1", className)}>
      {names.map((name) => (
        <Badge key={name} variant="outline" className="max-w-full gap-1 text-[10px] font-semibold">
          <Building2 className="h-3 w-3 shrink-0 text-muted-foreground" />
          <span className="truncate" title={name}>
            {name}
          </span>
        </Badge>
      ))}
    </div>
  );
}
