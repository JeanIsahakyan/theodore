/** Archive asks first only when sub-spaces go with the space (docs/spaces.md
 *  §7 "Archive takes the sub-spaces along"): how many, and that running ones
 *  are stopped. Opened by `archive` with the space id as its modal target. */
import { useState } from 'react';
import { Button } from '@heroui/react';
import { observer } from 'mobx-react-lite';
import { api } from '../../core/api';
import { useRootStore, useUi } from '../../stores/context';
import { Shell } from '../bits';
import { ARCHIVE_SUBS_NOTE, archiveConfirmCopy, subtreeOf } from './subspaces';

export const ArchiveSpaceModal = observer(function ArchiveSpaceModal() {
  const store = useRootStore();
  const ui = useUi();
  const [busy, setBusy] = useState(false);
  const id = ui.modalTargets[0];
  const space = id ? store.models.spaces.get(id) : undefined;
  if (!space) return null;
  const subs = subtreeOf(space.id, store.models.spaces.all(), false).length;
  const title = archiveConfirmCopy(subs);
  return (
    <Shell
      title={title}
      onClose={() => ui.closeModal()}
      footer={
        <>
          <Button variant="secondary" onPress={() => ui.closeModal()}>
            Cancel
          </Button>
          <Button
            className="archive-confirm"
            isDisabled={busy}
            onPress={() => {
              setBusy(true);
              void api
                .archiveSpace(space.id)
                .then(() => {
                  ui.closeModal();
                  if (ui.route.name === 'space' && ui.route.id === space.id) {
                    ui.goBack();
                  }
                })
                .catch(() => setBusy(false));
            }}
          >
            Archive
          </Button>
        </>
      }
    >
      <p className="text-sm text-muted">{ARCHIVE_SUBS_NOTE}</p>
    </Shell>
  );
});
