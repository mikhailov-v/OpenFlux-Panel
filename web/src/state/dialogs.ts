import { ref, type Ref } from 'vue';
import type { Router } from 'vue-router';
import type { AccountProvider, ManagedNode, NodeProfile } from '../../../shared/models';

const onAccounts = (path: string) => path === '/accounts' || path.startsWith('/accounts/');

/** Dialogs over the pages: the node editor, confirmations and a node's client profile. */
export function createDialogs(router: Router, engineReady: Ref<boolean>) {
  const editor = ref<{ kind: 'create' | 'configure' | 'duplicate'; node?: ManagedNode } | null>(null),
    purgeTarget = ref<ManagedNode | null>(null),
    deleteTarget = ref<ManagedNode | null>(null),
    renameTarget = ref<ManagedNode | null>(null),
    newName = ref(''),
    profile = ref<NodeProfile | null>(null);
  /**
   * The node editor sent the owner to add an account: the editor stays open, hidden,
   * until they come back to the page it was opened on.
   */
  const editorAccounts = ref<{ origin: string; provider: AccountProvider } | null>(null);

  function closeDialogs() {
    editor.value = null;
    purgeTarget.value = null;
    deleteTarget.value = null;
    renameTarget.value = null;
    profile.value = null;
  }
  /** Without a ready engine the device page comes first: that is where it is installed. */
  function createNode() {
    if (!engineReady.value) {
      void router.push('/device');
      return;
    }
    editor.value = { kind: 'create' };
  }
  function addEditorAccount(provider: AccountProvider) {
    if (!editor.value) return;
    editorAccounts.value = { origin: router.currentRoute.value.fullPath, provider };
    void router.push('/accounts');
  }
  /** Navigation closes dialogs, except on the way to add an account for the editor and back. */
  function routeChanged(to: string, from: string) {
    const trip = editorAccounts.value;
    if (trip && from.startsWith('/accounts') && to === trip.origin) {
      editorAccounts.value = null;
      return;
    }
    const toAccounts = onAccounts(router.currentRoute.value.path);
    if (trip && toAccounts && (from === trip.origin || from.startsWith('/accounts'))) return;
    editorAccounts.value = null;
    closeDialogs();
  }
  function reset() {
    closeDialogs();
    editorAccounts.value = null;
    newName.value = '';
  }
  return {
    editor,
    purgeTarget,
    deleteTarget,
    renameTarget,
    newName,
    profile,
    editorAccounts,
    closeDialogs,
    createNode,
    addEditorAccount,
    routeChanged,
    reset,
  };
}
export type Dialogs = ReturnType<typeof createDialogs>;
