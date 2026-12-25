import { create } from 'zustand';
import { notifications } from '@mantine/notifications';
import { isAuthSessionMissingError } from '@supabase/supabase-js';
import { BreedingInventory, MountCategory } from '../types/mount';
import { supabase } from '@/lib/supabase';

export type ObjectiveTarget = { targetId: string; targetType: 'monture' | 'succes'; allowCloning: boolean };

interface BreedingState {
  inventory: BreedingInventory;
  objectives: Partial<Record<MountCategory, ObjectiveTarget>>;
  /** Persists allowCloning per category independently of whether an objective is active. */
  allowCloningByCategory: Partial<Record<MountCategory, boolean>>;
  /** Mounts the user is looking for in trades (saved in the `trade_wanted` table). */
  wantedMounts: Record<string, { male: boolean; female: boolean }>;
  setMaleCount: (mountId: string, count: number) => void;
  setFemaleCount: (mountId: string, count: number) => void;
  setDone: (mountId: string, done: boolean) => void;
  setStepDone: (mountId: string, stepDone: boolean) => void;
  setStepCount: (mountId: string, stepCount: number) => void;
  setStepMaleCount: (mountId: string, count: number) => void;
  setStepFemaleCount: (mountId: string, count: number) => void;
  setWanted: (mountId: string, gender: 'male' | 'female', wanted: boolean) => Promise<void>;
  setObjective: (category: MountCategory, targetId: string, targetType: 'monture' | 'succes') => Promise<void>;
  setAllowCloning: (category: MountCategory, allowCloning: boolean) => Promise<void>;
  removeObjective: (category: MountCategory) => Promise<void>;
  loadFromSupabase: (userId: string) => Promise<void>;
  resetAll: (userId: string) => Promise<void>;
  /** Vide toutes les données affichées (utilisé à la déconnexion). */
  clear: () => void;
}

/** Prévient le joueur qu'une modification n'a pas été enregistrée (un seul message à la fois). */
function notifySaveError() {
  notifications.show({
    id: 'breeding-save-error',
    title: 'Enregistrement impossible',
    message: 'Votre modification n\'a pas été enregistrée. Vérifiez votre connexion et réessayez.',
    color: 'red',
  });
}

/**
 * Joueur connecté : son identifiant, `null` si personne n'est connecté (rien à enregistrer),
 * ou `undefined` si la vérification elle-même a échoué (réseau coupé) : c'est alors un échec.
 */
async function getUserId(): Promise<string | null | undefined> {
  const { data, error } = await supabase.auth.getUser();
  if (data.user) return data.user.id;
  return error && !isAuthSessionMissingError(error) ? undefined : null;
}

/** Dernier état de chaque monture confirmé par la base, pour revenir en arrière si un enregistrement échoue. */
const savedInventory = new Map<string, BreedingInventory[string]>();

async function upsertToSupabase(userId: string, mountId: string, entry: BreedingInventory[string]) {
  const e = entry ?? {};
  const { error } = await supabase.from('breeding_inventory').upsert({
    user_id: userId,
    mount_id: mountId,
    male_count: e.maleCount ?? 0,
    female_count: e.femaleCount ?? 0,
    done: e.done ?? false,
    step_done: e.stepDone ?? false,
    step_count: e.stepCount ?? 0,
    step_male_count: e.stepMaleCount ?? 0,
    step_female_count: e.stepFemaleCount ?? 0,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'user_id,mount_id' });
  return error;
}

// Per-mount debounce: batches rapid changes into a single DB write.
const DEBOUNCE_MS = 2000;
const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
const dirtyMounts = new Set<string>();

function scheduleDebouncedUpsert(mountId: string) {
  dirtyMounts.add(mountId);
  const existing = pendingTimers.get(mountId);
  if (existing) clearTimeout(existing);
  pendingTimers.set(mountId, setTimeout(() => flushMount(mountId), DEBOUNCE_MS));
}

async function flushMount(mountId: string) {
  pendingTimers.delete(mountId);
  dirtyMounts.delete(mountId);
  const userId = await getUserId();
  if (userId === null) return;
  const entry = useBreedingStore.getState().inventory[mountId];
  const error = userId === undefined ? true : await upsertToSupabase(userId, mountId, entry);
  if (!error) {
    savedInventory.set(mountId, entry);
    return;
  }
  notifySaveError();
  // Une modification plus récente de cette monture est déjà en attente : elle sera enregistrée
  // (ou signalée) à son tour, on ne l'efface pas.
  if (pendingTimers.has(mountId)) return;
  // Sinon, on remet l'écran dans l'état réel (le dernier état enregistré en base).
  useBreedingStore.setState((state) => {
    const inventory = { ...state.inventory };
    const saved = savedInventory.get(mountId);
    if (saved) inventory[mountId] = saved;
    else delete inventory[mountId];
    return { inventory };
  });
}

/** Flush all pending debounced writes immediately. */
export function flushAllPending(): Promise<void> {
  const writes: Promise<void>[] = [];
  for (const [mountId, timer] of pendingTimers) {
    clearTimeout(timer);
    pendingTimers.delete(mountId);
    writes.push(flushMount(mountId));
  }
  return Promise.all(writes).then(() => undefined);
}

/** Cancel all pending debounced writes without saving them (used by the reset). */
function cancelAllPending() {
  for (const timer of pendingTimers.values()) clearTimeout(timer);
  pendingTimers.clear();
  dirtyMounts.clear();
}

/** Test uniquement : annule les écritures en attente et oublie l'état enregistré. */
export function resetPendingForTests() {
  cancelAllPending();
  savedInventory.clear();
}

// Flush on page unload so no data is lost.
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', flushAllPending);
}

export const useBreedingStore = create<BreedingState>()((set, get) => ({
  inventory: {},
  objectives: {},
  allowCloningByCategory: {},
  wantedMounts: {},

  setMaleCount: (mountId, count) => {
    const clamped = Math.max(0, count);
    set((state) => ({
      inventory: {
        ...state.inventory,
        [mountId]: { ...state.inventory[mountId], maleCount: clamped },
      },
    }));
    scheduleDebouncedUpsert(mountId);
  },

  setFemaleCount: (mountId, count) => {
    const clamped = Math.max(0, count);
    set((state) => ({
      inventory: {
        ...state.inventory,
        [mountId]: { ...state.inventory[mountId], femaleCount: clamped },
      },
    }));
    scheduleDebouncedUpsert(mountId);
  },

  setWanted: async (mountId, gender, wanted) => {
    const apply = (value: boolean) =>
      set((state) => {
        const current = state.wantedMounts[mountId] ?? { male: false, female: false };
        return {
          wantedMounts: {
            ...state.wantedMounts,
            [mountId]: { ...current, [gender]: value },
          },
        };
      });
    apply(wanted);
    const userId = await getUserId();
    if (userId === null) return;
    const { error } = userId === undefined
      ? { error: true }
      : wanted
      ? await supabase.from('trade_wanted').upsert(
          { user_id: userId, mount_id: mountId, gender },
          { onConflict: 'user_id,mount_id,gender' }
        )
      : await supabase.from('trade_wanted').delete()
          .eq('user_id', userId).eq('mount_id', mountId).eq('gender', gender);
    // Enregistrement échoué : on remet l'écran dans l'état réel plutôt que d'afficher un faux succès.
    if (error) {
      apply(!wanted);
      notifySaveError();
    }
  },

  setDone: (mountId, done) => {
    set((state) => ({
      inventory: {
        ...state.inventory,
        [mountId]: { ...state.inventory[mountId], done },
      },
    }));
    scheduleDebouncedUpsert(mountId);
  },

  setStepDone: (mountId, stepDone) => {
    set((state) => ({
      inventory: {
        ...state.inventory,
        [mountId]: {
          ...state.inventory[mountId],
          stepDone,
          // Checking a step also marks the mount as obtained in résumé
          ...(stepDone ? { done: true } : {}),
        },
      },
    }));
    scheduleDebouncedUpsert(mountId);
  },

  setStepCount: (mountId, stepCount) => {
    const clamped = Math.max(0, stepCount);
    set((state) => ({
      inventory: {
        ...state.inventory,
        [mountId]: { ...state.inventory[mountId], stepCount: clamped },
      },
    }));
    scheduleDebouncedUpsert(mountId);
  },

  setStepMaleCount: (mountId, count) => {
    const clamped = Math.max(0, count);
    set((state) => ({
      inventory: {
        ...state.inventory,
        [mountId]: { ...state.inventory[mountId], stepMaleCount: clamped },
      },
    }));
    scheduleDebouncedUpsert(mountId);
  },

  setStepFemaleCount: (mountId, count) => {
    const clamped = Math.max(0, count);
    set((state) => ({
      inventory: {
        ...state.inventory,
        [mountId]: { ...state.inventory[mountId], stepFemaleCount: clamped },
      },
    }));
    scheduleDebouncedUpsert(mountId);
  },

  removeObjective: async (category) => {
    const previous = get().objectives[category];
    set((state) => {
      const next = { ...state.objectives };
      delete next[category];
      return { objectives: next };
    });
    const userId = await getUserId();
    if (userId === null) return;
    const { error } = userId === undefined
      ? { error: true }
      : await supabase.from('user_objectives').delete().eq('user_id', userId).eq('category', category);
    // Suppression refusée : on remet l'objectif à l'écran plutôt que d'afficher un faux succès.
    if (error) {
      notifySaveError();
      if (previous) set((state) => ({ objectives: { ...state.objectives, [category]: previous } }));
    }
  },

  setObjective: async (category, targetId, targetType) => {
    const previous = get().objectives[category];
    set((state) => ({
      objectives: {
        ...state.objectives,
        [category]: { targetId, targetType, allowCloning: state.allowCloningByCategory[category] ?? state.objectives[category]?.allowCloning ?? false },
      },
    }));
    const userId = await getUserId();
    if (userId === null) return;
    const allowCloning = get().objectives[category]?.allowCloning ?? false;
    const { error } = userId === undefined ? { error: true } : await supabase.from('user_objectives').upsert(
      { user_id: userId, category, target_id: targetId, target_type: targetType, allow_cloning: allowCloning, updated_at: new Date().toISOString() },
      { onConflict: 'user_id,category' }
    );
    // Enregistrement échoué : on remet l'objectif précédent (ou aucun) à l'écran.
    if (error) {
      notifySaveError();
      set((state) => {
        const next = { ...state.objectives };
        if (previous) next[category] = previous;
        else delete next[category];
        return { objectives: next };
      });
    }
  },

  setAllowCloning: async (category, allowCloning) => {
    const previousByCategory = get().allowCloningByCategory[category];
    const previousObjective = get().objectives[category];
    set((state) => {
      const current = state.objectives[category];
      return {
        allowCloningByCategory: { ...state.allowCloningByCategory, [category]: allowCloning },
        objectives: current ? { ...state.objectives, [category]: { ...current, allowCloning } } : state.objectives,
      };
    });
    const userId = await getUserId();
    if (userId === null) return;
    const { error } = userId === undefined ? { error: true } : await supabase.from('user_objectives')
      .update({ allow_cloning: allowCloning, updated_at: new Date().toISOString() })
      .eq('user_id', userId)
      .eq('category', category);
    // Enregistrement échoué : on remet l'option « clonage » dans son état précédent.
    if (error) {
      notifySaveError();
      set((state) => {
        const current = state.objectives[category];
        const byCategory = { ...state.allowCloningByCategory };
        if (previousByCategory === undefined) delete byCategory[category];
        else byCategory[category] = previousByCategory;
        return {
          allowCloningByCategory: byCategory,
          objectives: current && previousObjective
            ? { ...state.objectives, [category]: { ...current, allowCloning: previousObjective.allowCloning } }
            : state.objectives,
        };
      });
    }
  },

  loadFromSupabase: async (userId) => {
    const [inventoryRes, objectivesRes, wantedRes] = await Promise.all([
      supabase.from('breeding_inventory').select('mount_id, male_count, female_count, done, step_done, step_count, step_male_count, step_female_count').eq('user_id', userId),
      supabase.from('user_objectives').select('category, target_id, target_type, allow_cloning').eq('user_id', userId),
      supabase.from('trade_wanted').select('mount_id, gender').eq('user_id', userId),
    ]);

    if (wantedRes.data) {
      const wantedMounts: Record<string, { male: boolean; female: boolean }> = {};
      for (const row of wantedRes.data) {
        const current = wantedMounts[row.mount_id] ?? { male: false, female: false };
        if (row.gender === 'male' || row.gender === 'female') current[row.gender as 'male' | 'female'] = true;
        wantedMounts[row.mount_id] = current;
      }
      set({ wantedMounts });
    }

    if (inventoryRes.data) {
      const inventory: BreedingInventory = {};
      savedInventory.clear();
      for (const row of inventoryRes.data) {
        inventory[row.mount_id] = {
          maleCount: row.male_count,
          femaleCount: row.female_count,
          done: row.done ?? false,
          stepDone: row.step_done ?? false,
          stepCount: row.step_count ?? 0,
          stepMaleCount: row.step_male_count ?? 0,
          stepFemaleCount: row.step_female_count ?? 0,
        };
        savedInventory.set(row.mount_id, inventory[row.mount_id]);
      }
      set({ inventory });
    }

    if (objectivesRes.data) {
      const objectives: Partial<Record<MountCategory, ObjectiveTarget>> = {};
      const allowCloningByCategory: Partial<Record<MountCategory, boolean>> = {};
      for (const row of objectivesRes.data) {
        const cat = row.category as MountCategory;
        const allowCloning = row.allow_cloning ?? false;
        objectives[cat] = { targetId: row.target_id, targetType: row.target_type, allowCloning };
        allowCloningByCategory[cat] = allowCloning;
      }
      set({ objectives, allowCloningByCategory });
    }
  },

  resetAll: async (userId) => {
    // Sans cela, une sauvegarde différée de moins de 2 s réécrirait une monture après l'effacement.
    cancelAllPending();
    const results = await Promise.all([
      supabase.from('breeding_inventory').delete().eq('user_id', userId),
      supabase.from('user_objectives').delete().eq('user_id', userId),
      supabase.from('trade_wanted').delete().eq('user_id', userId),
    ]);
    // Une suppression a échoué : on réaffiche l'état réel de la base plutôt qu'un écran vidé à tort.
    if (results.some((r) => r.error)) {
      await get().loadFromSupabase(userId);
      return;
    }
    savedInventory.clear();
    set({ inventory: {}, objectives: {}, allowCloningByCategory: {}, wantedMounts: {} });
  },

  clear: () => {
    savedInventory.clear();
    set({ inventory: {}, objectives: {}, allowCloningByCategory: {}, wantedMounts: {} });
  },
}));
