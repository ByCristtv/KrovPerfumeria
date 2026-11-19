import Link from "next/link";

const TABS = [
  { key: "config", label: "Configuración", path: "" },
  { key: "participants", label: "Participantes", path: "/participants" },
  { key: "draw", label: "Sorteo", path: "/draw" },
] as const;

export type GiveawayAdminTab = (typeof TABS)[number]["key"];

/** Sub-navigation shared by the three screens of one giveaway. */
export default function GiveawayAdminNav({ giveawayId, current }: { giveawayId: string; current: GiveawayAdminTab }) {
  return (
    <nav aria-label="Secciones del sorteo" className="mb-8 flex gap-1 overflow-x-auto border-b border-krov-smoke">
      {TABS.map((tab) => {
        const active = tab.key === current;
        return (
          <Link
            key={tab.key}
            href={`/admin/giveaways/${giveawayId}${tab.path}`}
            aria-current={active ? "page" : undefined}
            className={`-mb-px whitespace-nowrap border-b-2 px-4 py-3 text-xs uppercase tracking-[0.16em] transition-colors ${
              active ? "border-krov-blood text-krov-bone" : "border-transparent text-krov-ash hover:text-krov-rose"
            }`}
          >
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}
