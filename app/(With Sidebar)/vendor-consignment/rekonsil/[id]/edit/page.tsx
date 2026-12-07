"use client";

import { useParams } from "next/navigation";
import { RekonsilForm } from "@/components/vendor-consignment/rekonsil-form";

export default function EditRekonsilPage() {
  const params = useParams<{ id: string }>();
  return <RekonsilForm rekonsilId={Number(params.id)} />;
}
