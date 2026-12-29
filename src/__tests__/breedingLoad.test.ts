import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

type Row = Record<string, unknown>;

// Faux client Supabase : une ligne d'inventaire en base, et des réponses que chaque test peut faire
// échouer ou retarder.
const db = vi.hoisted(() => ({
  user: { id: 'joueur-test' } as { id: string } | null,
  loadError: null as unknown,
  rows: [] as Record<string, unknown>[],
  writes: [] as Record<string, unknown>[],
  loadGate: null as Promise<void> | null,
  writeGate: null as Promise<void> | null,
}));

vi.mock('@/lib/supabase', () => ({
  supabase: {
    auth: { getUser: () => Promise.resolve({ data: { user: db.user }, error: null }) },
    from: (table: string) => ({
      select: () => ({
        eq: async () => {
          // La base répond avec son état au moment de la demande, même si la réponse arrive plus tard.
          const answer = db.loadError
            ? { data: null, error: db.loadError }
            : { data: table === 'breeding_inventory' ? db.rows.map((r) => ({ ...r })) : [], error: null };
          await db.loadGate;
          return answer;
        },
      }),
      delete: () => ({
        eq: async () => {
          if (table === 'breeding_inventory') db.rows = [];
          return { error: null };
        },
      }),
      upsert: async (row: Record<string, unknown>) => {
        await db.writeGate;
        db.writes.push(row);
        db.rows = [...db.rows.filter((r) => r.mount_id !== row.mount_id), row];
        return { error: null };
      },
    }),
  },
}));

const show = vi.hoisted(() => vi.fn());
const hide = vi.hoisted(() => vi.fn());
vi.mock('@mantine/notifications', () => ({ notifications: { show, hide } }));

import { useBreedingStore, flushAllPending, resetPendingForTests } from '@/store/useBreedingStore';

const saved: Row = {
  mount_id: 'm', male_count: 7, female_count: 4, done: true, step_done: false,
  step_count: 2, step_male_count: 1, step_female_count: 1,
};
const store = () => useBreedingStore.getState();
const load = (id = 'joueur-test') => store().loadFromSupabase(id);
const shownIds = () => show.mock.calls.map(([n]) => n.id);
function gate() {
  let open = () => {};
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

describe("chargement de l'inventaire", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(db, { user: { id: 'joueur-test' }, loadError: null, rows: [{ ...saved }], writes: [], loadGate: null, writeGate: null });
    show.mockClear();
    hide.mockClear();
    resetPendingForTests();
    useBreedingStore.setState({ inventory: {}, objectives: {}, allowCloningByCategory: {}, wantedMounts: {} });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('connexion normale : la modification est enregistrée avec les autres valeurs, sans message', async () => {
    await load();
    store().setMaleCount('m', 8);
    await vi.advanceTimersByTimeAsync(2000);
    expect(db.writes).toHaveLength(1);
    expect(db.writes[0]).toMatchObject({ male_count: 8, female_count: 4, done: true, step_count: 2 });
    expect(show).not.toHaveBeenCalled();
  });

  it("chargement en échec : message, et un clic n'écrase rien en base", async () => {
    db.loadError = { message: 'réseau coupé' };
    await Promise.all([load(), load()]);
    expect(new Set(shownIds())).toEqual(new Set(['breeding-load-error']));

    store().setMaleCount('m', 1);
    await flushAllPending();
    expect(db.writes).toHaveLength(0);
    expect(shownIds()).toContain('breeding-not-loaded');
    expect(store().inventory.m).toBeUndefined();

    db.loadError = null;
    await load();
    expect(store().inventory.m).toMatchObject({ maleCount: 7, femaleCount: 4, done: true });
    expect(hide).toHaveBeenCalledWith('breeding-load-error');
  });

  it('clic pendant le tout premier chargement : annulé avec un message, la base est intacte', async () => {
    const g = gate();
    db.loadGate = g.promise;
    const loading = load();
    store().setMaleCount('m', 1);
    g.open();
    await loading;
    await vi.advanceTimersByTimeAsync(2000);
    expect(db.writes).toHaveLength(0);
    expect(shownIds()).toEqual(['breeding-not-loaded']);
    expect(store().inventory.m?.maleCount).toBe(7);
  });

  it('rechargement juste après un clic : la modification est gardée puis enregistrée', async () => {
    await load();
    store().setMaleCount('m', 9);
    await load();
    expect(store().inventory.m?.maleCount).toBe(9);
    await vi.advanceTimersByTimeAsync(2000);
    expect(db.rows[0]).toMatchObject({ male_count: 9, female_count: 4 });
  });

  it("rechargement pendant l'écriture : la modification est gardée", async () => {
    await load();
    const g = gate();
    db.writeGate = g.promise;
    store().setMaleCount('m', 9);
    const writing = flushAllPending();
    await load();
    expect(store().inventory.m?.maleCount).toBe(9);
    g.open();
    await writing;
    expect(db.rows[0]).toMatchObject({ male_count: 9 });
    expect(store().inventory.m?.maleCount).toBe(9);
  });

  it("réponse de rechargement plus ancienne que l'écriture : la modification est gardée", async () => {
    await load();
    const g = gate();
    db.loadGate = g.promise;
    const loading = load();
    store().setMaleCount('m', 9);
    await flushAllPending();
    g.open();
    await loading;
    expect(store().inventory.m?.maleCount).toBe(9);
  });

  it("rechargement en échec après un premier succès : l'affichage reste et on enregistre toujours", async () => {
    await load();
    db.loadError = { message: 'réseau coupé' };
    await load();
    expect(show).not.toHaveBeenCalled();
    store().setMaleCount('m', 8);
    await flushAllPending();
    expect(db.rows[0]).toMatchObject({ male_count: 8, female_count: 4 });
  });

  it("changement de compte : l'inventaire chargé pour un joueur ne permet pas d'écrire pour un autre", async () => {
    await load();
    store().clear();
    db.user = { id: 'autre-joueur' };
    db.loadError = { message: 'réseau coupé' };
    await load('autre-joueur');
    store().setMaleCount('m', 1);
    await flushAllPending();
    expect(db.writes).toHaveLength(0);
  });

  it("déconnexion pendant un chargement : les données de l'ancien joueur ne réapparaissent pas", async () => {
    const g = gate();
    db.loadGate = g.promise;
    const loading = load();
    store().clear();
    g.open();
    await loading;
    expect(store().inventory).toEqual({});
  });

  it('après une remise à zéro réussie, on peut de nouveau enregistrer', async () => {
    await load();
    await store().resetAll('joueur-test');
    store().setMaleCount('m', 1);
    await flushAllPending();
    expect(db.writes).toHaveLength(1);
    expect(show).not.toHaveBeenCalled();
  });

  it("visiteur non connecté : rien n'est envoyé, aucun message, la valeur reste", async () => {
    db.user = null;
    store().setMaleCount('m', 3);
    await flushAllPending();
    expect(db.writes).toHaveLength(0);
    expect(show).not.toHaveBeenCalled();
    expect(store().inventory.m?.maleCount).toBe(3);
  });
});
