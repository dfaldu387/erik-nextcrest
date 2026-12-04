// Which SmarterContact account (Primary, Z, ...) a conversation belongs to.
export function AccountBadge({ name }: { name: string }) {
  if (!name) return null;
  return (
    <span
      className="whitespace-nowrap rounded-full border border-border px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide text-muted-foreground"
      title={`SmarterContact account: ${name}`}
    >
      {name}
    </span>
  );
}
