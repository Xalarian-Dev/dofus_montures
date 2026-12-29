import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Faux client Supabase : chaque test choisit si l'enregistrement réussit ou échoue.
const db = vi.hoisted(() => ({
  user: { id: 'joueur-test' } as { id: string } | null,
  authError: null as unknown,
  writeError: null as unknown,
}));

vi.mock('@/lib/supabase', () => {
  const result = () => Promise.resolve({ data: db.writeError ? null : [], error: db.writeError });
  const query = () => {
    const q: Record<string, unknown> = {};
    q.select = () => q;
    q.upsert = () => result();
    q.update = () => q;
    q.delete = () => q;
    q.eq = () => Object.assign(result(), q);
    return q;
  };
  return {
    supabase: {
      auth: { getUser: () => Promise.resolve({ data: { user: db.user }, error: db.authError }) },
      from: query,
    },
  };
});

const show = vi.hoisted(() => vi.fn());
vi.mock('@mantine/notifications', () => ({ notifications: { show, hide: vi.fn() } }));

import { useBreedingStore, flushAllPending, resetPendingForTests } from '@/store/useBreedingStore';

describe("échec d'enregistrement de l'élevage", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    db.user = { id: 'joueur-test' };
    db.authError = null;
    db.writeError = null;
    show.mockClear();
    resetPendingForTests();
    useBreedingStore.setState({ inventory: {}, objectives: {}, allowCloningByCategory: {}, wantedMounts: {} });
    // Un joueur connecté a toujours un inventaire chargé avant d'enregistrer (ticket #102).
    await useBreedingStore.getState().loadFromSupabase('joueur-test');
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("enregistrement réussi : pas de message, la valeur reste", async () => {
    useBreedingStore.getState().setMaleCount('m1', 3);
    await flushAllPending();
    expect(show).not.toHaveBeenCalled();
    expect(useBreedingStore.getState().inventory.m1?.maleCount).toBe(3);
  });

  it("échec : message d'erreur et retour à la dernière valeur enregistrée", async () => {
    useBreedingStore.getState().setMaleCount('m1', 2);
    await flushAllPending();
    db.writeError = { message: 'réseau coupé' };
    useBreedingStore.getState().setMaleCount('m1', 5);
    await flushAllPending();
    expect(show).toHaveBeenCalledTimes(1);
    expect(useBreedingStore.getState().inventory.m1?.maleCount).toBe(2);
  });

  it("réseau coupé dès la vérification du compte : c'est aussi un échec signalé", async () => {
    db.user = null;
    db.authError = { name: 'AuthRetryableFetchError', message: 'Failed to fetch', status: 0 };
    useBreedingStore.getState().setDone('m2', true);
    await flushAllPending();
    expect(show).toHaveBeenCalledTimes(1);
    expect(useBreedingStore.getState().inventory.m2).toBeUndefined();
  });

  it("visiteur non connecté : rien n'est envoyé, aucun message", async () => {
    db.user = null;
    useBreedingStore.getState().setDone('m3', true);
    await flushAllPending();
    expect(show).not.toHaveBeenCalled();
    expect(useBreedingStore.getState().inventory.m3?.done).toBe(true);
  });

  it("objectif : en cas d'échec, message et retour à l'état précédent", async () => {
    db.writeError = { message: 'réseau coupé' };
    await useBreedingStore.getState().setObjective('dragodindes', 'm1', 'monture');
    expect(show).toHaveBeenCalledTimes(1);
    expect(useBreedingStore.getState().objectives.dragodindes).toBeUndefined();
  });

  it("option clonage : en cas d'échec, message et retour à l'état précédent", async () => {
    useBreedingStore.setState({
      objectives: { dragodindes: { targetId: 'm1', targetType: 'monture', allowCloning: false } },
      allowCloningByCategory: { dragodindes: false },
    });
    db.writeError = { message: 'réseau coupé' };
    await useBreedingStore.getState().setAllowCloning('dragodindes', true);
    expect(show).toHaveBeenCalledTimes(1);
    expect(useBreedingStore.getState().objectives.dragodindes?.allowCloning).toBe(false);
    expect(useBreedingStore.getState().allowCloningByCategory.dragodindes).toBe(false);
  });
});
