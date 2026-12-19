import { IconWarn, IconX } from "../Icons";
import { Button, IconButton } from "../ui";
import { INPUT } from "./fields";
import { riskyEnvKey } from "./form";

type Row = { k: string; v: string };

export function EnvEditor({ rows, onChange }: { rows: Row[]; onChange: (rows: Row[]) => void }) {
  const set = (i: number, patch: Partial<Row>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const risky = [...new Set(rows.map((r) => r.k.trim()).filter(riskyEnvKey))];
  return (
    <div className="space-y-1.5">
      {rows.length === 0 && <p className="text-[12px] text-faint">No variables. PORT is always set for you.</p>}
      {rows.map((r, i) => (
        <div key={i} className="flex items-center gap-1.5">
          <input
            value={r.k}
            onChange={(e) => set(i, { k: e.target.value.replace(/\s/g, "") })}
            placeholder="KEY"
            aria-label={`Variable ${i + 1} name`}
            className={`${INPUT} num w-[38%] ${riskyEnvKey(r.k.trim()) ? "border-warn" : ""}`}
          />
          <span className="text-faint">=</span>
          <input value={r.v} onChange={(e) => set(i, { v: e.target.value })} placeholder="value" aria-label={`Variable ${r.k || i + 1} value`} className={`${INPUT} num`} />
          <IconButton label="Remove variable" onClick={() => onChange(rows.filter((_, j) => j !== i))}>
            <IconX size={12} />
          </IconButton>
        </div>
      ))}
      {risky.length > 0 && (
        <p className="flex items-start gap-1.5 rounded bg-yellow-bg px-2 py-1.5 text-[12px] text-yellow-fg">
          <IconWarn size={12} className="mt-0.5 shrink-0" />
          <span>
            <span className="num">{risky.join(", ")}</span> change{risky.length === 1 ? "s" : ""} what runs or how the shell starts. Only set
            {risky.length === 1 ? " it" : " them"} if you trust the value.
          </span>
        </p>
      )}
      <Button size="sm" variant="ghost" onClick={() => onChange([...rows, { k: "", v: "" }])}>
        + Add variable
      </Button>
    </div>
  );
}
