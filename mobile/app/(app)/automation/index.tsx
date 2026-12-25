/**
 * `/automation`: where a bot reply's "enable the repo" / "no computer or
 * cloud to run on" link and a schedule's link land (docs/automation.md
 * "Reporting back"). Automation is set up in the desktop app, so this
 * screen says where; nothing to change here.
 */
import { View } from 'react-native';
import { MainHeader } from '../../../src/components/main-header';
import { useGlassHeaderInset } from '../../../src/shell/glassHeader';
import { backHome } from '../../../src/shell/navigate';
import { Empty } from '../../../src/ui/kit';
import { Button } from '../../../src/ui/native';

export const AUTOMATION_SETUP = {
  title: 'Set up automation on your computer',
  hint: 'Open Theodore on your Mac ─▶ Settings ─▶ Integrations: connect GitHub, Linear or Slack, turn automation on for a repo, add schedules, and choose where runs go (the cloud or your computer).',
};

export default function AutomationScreen() {
  const top = useGlassHeaderInset();
  return (
    <View style={{ paddingTop: top }}>
      <MainHeader title="Automation" />
      <Empty title={AUTOMATION_SETUP.title} hint={AUTOMATION_SETUP.hint}>
        <View style={{ marginTop: 16 }}>
          <Button label="Home" onPress={backHome} testID="automation-home" />
        </View>
      </Empty>
    </View>
  );
}
