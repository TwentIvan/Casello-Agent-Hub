import { Fragment, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import {
  Bot,
  Boxes,
  ChevronLeft,
  ChevronRight,
  Cpu,
  LayoutDashboard,
  LayoutTemplate,
  PlayCircle,
  ShieldCheck,
  Sparkles,
  UserRound,
  Users,
  type LucideIcon,
} from "lucide-react";
import {
  getGetDashboardStatsQueryKey,
  getListUnreadTeamEventsQueryKey,
  useGetDashboardStats,
  useListUnreadTeamEvents,
} from "@workspace/api-client-react";
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar";
import { BudgetGuard } from "@/components/budget/budget";
import { CaveVault } from "@/components/brand/cave";
import { LedDot } from "@/components/brand/led";
import { AlfredMark, BarbaraMark } from "@/components/brand/marks";
import { ConsolePanelDock } from "@/components/panel/console-panel-sheet";
import { usePanel } from "@/components/panel/panel-context";
import { useSharedAlfredVoice } from "@/components/panel/voice-context";
import { Button } from "@/components/ui/button";
import { type Crumb, SECTION_LABELS, parentCrumb } from "@/lib/crumbs";
import { PageCrumbsProvider, useCrumbs } from "./page-crumbs";
import { UserMenu } from "./user-menu";

interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
}

interface NavGroup {
  /** Senza etichetta: la pagina iniziale, da sola in cima. */
  label?: string;
  items: NavItem[];
}

// Gruppi per quello che si fa: cosa aspetta e cosa lavora, le app e i loro agenti, i pezzi riusabili, le impostazioni.
// Alfred non è una voce di menu: si chiama dalla barra in alto.
const NAV_GROUPS: NavGroup[] = [
  { items: [{ href: "/", label: SECTION_LABELS.home, icon: LayoutDashboard }] },
  {
    label: "Lavoro",
    items: [
      { href: "/pending-actions", label: SECTION_LABELS.pending, icon: ShieldCheck },
      { href: "/teams", label: SECTION_LABELS.teams, icon: Users },
      { href: "/runs", label: SECTION_LABELS.runs, icon: PlayCircle },
    ],
  },
  {
    label: "App",
    items: [
      { href: "/apps", label: SECTION_LABELS.apps, icon: Boxes },
      // La Flotta è la scheda «Salute» di Agenti: sono gli stessi agenti
      { href: "/agents", label: SECTION_LABELS.agents, icon: Bot },
    ],
  },
  {
    label: "Libreria",
    items: [
      { href: "/team-templates", label: SECTION_LABELS.teamTemplates, icon: LayoutTemplate },
      { href: "/skills", label: SECTION_LABELS.skills, icon: Sparkles },
    ],
  },
  {
    label: "Impostazioni",
    items: [
      { href: "/models", label: SECTION_LABELS.models, icon: Cpu },
      { href: "/account", label: SECTION_LABELS.account, icon: UserRound },
    ],
  },
];

function isActive(href: string, location: string): boolean {
  if (href === "/") return location === "/";
  // Le analisi sono pagine di un'App, l'abbinamento di un Mac sta in Account
  if (href === "/apps" && location.startsWith("/analyses/")) return true;
  if (href === "/account" && location.startsWith("/nodes/")) return true;
  return location === href || location.startsWith(`${href}/`);
}

const UNREAD = { unread: true } as const;

function NavMenu({ location, groups }: { location: string; groups: NavGroup[] }) {
  const { setOpenMobile } = useSidebar();
  // Contatore delle azioni in attesa: si riallinea ogni 30 s e quando si torna sulla finestra.
  const stats = useGetDashboardStats({ query: { queryKey: getGetDashboardStatsQueryKey(), refetchInterval: 30_000 } });
  const pending = stats.data?.pendingActions ?? 0;
  // Notizie non lette del bollettino delle squadre attivate dall'utente
  const events = useListUnreadTeamEvents(UNREAD, {
    query: { queryKey: getListUnreadTeamEventsQueryKey(UNREAD), refetchInterval: 30_000 },
  });
  const unread = events.data?.length ?? 0;

  return (
    <>
      {groups.map((group) => (
        <SidebarGroup key={group.label ?? "home"} className="py-1">
          {group.label && <SidebarGroupLabel className="text-label text-ink-muted">{group.label}</SidebarGroupLabel>}
          <SidebarGroupContent>
            <SidebarMenu>
              {group.items.map((item) => (
                <SidebarMenuItem key={item.href}>
                  <SidebarMenuButton asChild isActive={isActive(item.href, location)} tooltip={item.label}>
                    {/* Su mobile la sidebar è un pannello sovrapposto: va chiusa dopo la scelta */}
                    <Link href={item.href} onClick={() => setOpenMobile(false)}>
                      <item.icon />
                      <span>{item.label}</span>
                    </Link>
                  </SidebarMenuButton>
                  {item.href === "/pending-actions" && pending > 0 && (
                    <SidebarMenuBadge className="rounded-none bg-brand font-mono text-on-brand" title={pendingLabel(pending)}>
                      {pending}
                    </SidebarMenuBadge>
                  )}
                  {item.href === "/teams" && unread > 0 && (
                    <SidebarMenuBadge
                      className="font-mono text-accent-text"
                      title={`${unread} ${unread === 1 ? "notizia non letta" : "notizie non lette"} nel bollettino`}
                    >
                      {unread}
                    </SidebarMenuBadge>
                  )}
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      ))}
    </>
  );
}

function pendingLabel(n: number): string {
  return `${n} ${n === 1 ? "voce" : "voci"} da confermare`;
}

/**
 * Il percorso della pagina («App / The Hub Up / Piano») sul buio della barra. Sugli schermi stretti resta la pagina
 * corrente con davanti il ritorno alla tappa precedente.
 */
function Crumbs({ crumbs }: { crumbs: Crumb[] }) {
  const parent = parentCrumb(crumbs);
  const current = crumbs.at(-1);
  if (!current) return null;
  return (
    <nav aria-label="Percorso" className="flex min-w-0 flex-1 items-center gap-1.5 font-mono text-sm">
      {parent?.href && (
        <Link
          href={parent.href}
          aria-label={`Torna a ${parent.label}`}
          title={`Torna a ${parent.label}`}
          className="-ml-1 shrink-0 rounded-sm p-1 text-roccia hover:bg-ardesia hover:text-nebbia md:hidden"
        >
          <ChevronLeft className="size-4" />
        </Link>
      )}
      <ol className="flex min-w-0 items-center gap-1.5">
        {crumbs.slice(0, -1).map((crumb) => (
          <Fragment key={`${crumb.href ?? ""}-${crumb.label}`}>
            <li className="hidden min-w-0 shrink md:block">
              {crumb.href ? (
                <Link href={crumb.href} className="block max-w-48 truncate text-roccia hover:text-nebbia hover:underline">
                  {crumb.label}
                </Link>
              ) : (
                <span className="block max-w-48 truncate text-roccia">{crumb.label}</span>
              )}
            </li>
            <li aria-hidden="true" className="hidden shrink-0 text-ardesia md:block">
              <ChevronRight className="size-3.5" />
            </li>
          </Fragment>
        ))}
        <li aria-current="page" className="min-w-0 truncate text-nebbia">
          {current.label}
        </li>
      </ol>
    </nav>
  );
}

/*
 * Barra in alto, fissa: resta in vista mentre la pagina scorre, con il menu, il logo (che apre il menu dell'account), il
 * percorso della pagina e a destra Barbara e Alfred. È buia in entrambi i temi, come la copertina del manuale; sotto ha
 * il pavimento di roccia.
 */
function TopBar() {
  const { openPanel } = usePanel();
  const { status } = useSharedAlfredVoice();
  const crumbs = useCrumbs();
  // Stesso contatore e stessa cache del badge del menu
  const stats = useGetDashboardStats({ query: { queryKey: getGetDashboardStatsQueryKey(), refetchInterval: 30_000 } });
  const pending = stats.data?.pendingActions ?? 0;
  const label = `Apri Alfred${pending > 0 ? `, ${pendingLabel(pending)}` : ""}${status !== "stopped" ? ", voce attiva" : ""}`;
  return (
    <header className="sticky top-0 z-20 flex h-14 shrink-0 flex-col bg-notte">
      <div className="flex min-h-0 flex-1 items-center gap-2 pl-4 pr-4 sm:gap-3 sm:pr-6">
        <SidebarTrigger className="-ml-1 shrink-0 text-nebbia hover:bg-ardesia hover:text-nebbia" />
        <UserMenu />
        <span aria-hidden="true" className="hidden h-5 w-px shrink-0 bg-ardesia md:block" />
        <Crumbs crumbs={crumbs} />
        <Button
          variant="ghost"
          size="icon"
          className="shrink-0 text-nebbia hover:bg-ardesia hover:text-nebbia"
          aria-label="Chiedi a Barbara, la Responsabile di Botcave"
          title="Chiedi a Barbara, la Responsabile di Botcave"
          onClick={() => openPanel("lead")}
        >
          {/* Barra buia in entrambi i temi: chiave chiara */}
          <BarbaraMark size={20} tone="dark" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="relative shrink-0 text-nebbia hover:bg-ardesia hover:text-nebbia"
          aria-label={label}
          title={label}
          onClick={() => openPanel("alfred")}
        >
          {/* Barra buia in entrambi i temi: papillon chiaro */}
          <AlfredMark size={20} tone="dark" />
          {pending > 0 && (
            <span className="absolute -right-1 -top-1 min-w-4 rounded-none bg-brand px-1 text-center font-mono text-[10px] leading-4 text-on-brand">
              {pending}
            </span>
          )}
          {status !== "stopped" && <LedDot state="work" className="absolute -bottom-0.5 -right-0.5" />}
        </Button>
      </div>
      {/* Il pavimento di roccia */}
      <div aria-hidden="true" className="h-1 shrink-0 bg-ardesia" />
    </header>
  );
}

/** La volta della caverna, intera, solo sulla pagina iniziale: scorre via con la pagina, la barra sotto resta. */
function HomeVault() {
  return (
    <div aria-hidden="true" className="h-16 shrink-0 bg-notte">
      <CaveVault />
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const [location] = useLocation();

  return (
    <PageCrumbsProvider>
      <SidebarProvider>
        <Sidebar collapsible="icon">
          <SidebarContent className="gap-0 py-1">
            <NavMenu location={location} groups={NAV_GROUPS} />
          </SidebarContent>
        </Sidebar>
        <SidebarInset className="min-w-0">
          {location === "/" && <HomeVault />}
          <TopBar />
          <main className="flex-1 p-4 md:p-6">{children}</main>
          <BudgetGuard />
        </SidebarInset>
        {/* Su una finestra larga il pannello sta qui, accanto alla pagina, senza coprirla */}
        <ConsolePanelDock />
      </SidebarProvider>
    </PageCrumbsProvider>
  );
}
