/**
 * A space a computer runs that this phone neither started nor follows,
 * opened from the list: `/computer/<dev_…>/<local id>`. A root screen like
 * `/space/<id>` (docs/mobile.md "The list comes from the cloud"): the main
 * header with ☰ and new space, no Back; its sub-spaces push
 * `/sub-space/<dev_…>/<child>`. The screen is `RemoteSpaceScreen`
 * (src/components/remote-space.tsx), read by its local id.
 */
import { useLocalSearchParams } from 'expo-router';
import { RemoteSpaceScreen } from '../../../../src/components/remote-space';

export default function ComputerSpaceScreen() {
  const { device, space } = useLocalSearchParams<{
    device: string;
    space: string;
  }>();
  return <RemoteSpaceScreen parent={device} child={space} root />;
}
