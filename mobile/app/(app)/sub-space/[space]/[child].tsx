/**
 * A sub-space, by its local id on the host: `/sub-space/<space>/<child>`
 * under a followed space, `/sub-space/<dev_…>/<child>` under a computer's
 * own space. Pushed with Back (docs/mobile.md "Sub-spaces"); the screen is
 * `RemoteSpaceScreen` (src/components/remote-space.tsx).
 */
import { useLocalSearchParams } from 'expo-router';
import { RemoteSpaceScreen } from '../../../../src/components/remote-space';

export default function SubSpaceScreen() {
  const { space, child } = useLocalSearchParams<{
    space: string;
    child: string;
  }>();
  return <RemoteSpaceScreen parent={space} child={child} />;
}
