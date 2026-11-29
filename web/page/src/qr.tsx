// A QR code, drawn as one SVG path.
import { useMemo } from "react";
import { encode } from "uqr";

// Dark on white whatever the look, with the quiet zone scanners need.
export function Qr(p: { text: string; label?: string }) {
  const { size, path } = useMemo(() => {
    const q = encode(p.text, { ecc: "M", border: 4 });
    let d = "";
    q.data.forEach((row, y) => row.forEach((on, x) => on && (d += `M${x} ${y}h1v1h-1z`)));
    return { size: q.size, path: d };
  }, [p.text]);
  return (
    <svg viewBox={`0 0 ${size} ${size}`} className="mx-auto block aspect-square w-full max-w-64 rounded-xl" role="img" aria-label={p.label ?? "QR code of the link"} shapeRendering="crispEdges">
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}
