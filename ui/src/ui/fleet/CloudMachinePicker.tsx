/** New space on Theodore Cloud: the machine size and what it costs in the
 *  plan's hours (docs/cloud-spaces.md "Desktop and phone"). Sizes the plan
 *  doesn't allow stay visible, disabled, with the plan that unlocks them. */
import { ToggleButton, ToggleButtonGroup } from '@heroui/react';
import type { FleetCloudOffer, FleetMachineSize } from '../../gen/contract';
import { MACHINE_LABEL, MACHINE_PLAN, cloudHint, machineSpecs } from './cloud';

export function CloudMachinePicker({
  offer,
  value,
  onChange,
}: {
  offer: FleetCloudOffer;
  value: FleetMachineSize | null;
  onChange: (size: FleetMachineSize) => void;
}) {
  const picked = offer.machines.find((m) => m.size === value);
  return (
    <div className="cloud-machine flex flex-col gap-1 px-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted">Machine</span>
        <ToggleButtonGroup
          size="sm"
          selectionMode="single"
          disallowEmptySelection
          aria-label="Machine size"
          selectedKeys={new Set(value ? [value] : [])}
          onSelectionChange={(keys) => {
            const v = [...keys][0];
            if (v) onChange(String(v) as FleetMachineSize);
          }}
        >
          {offer.machines.map((m, i) => (
            <ToggleButton
              key={m.size}
              id={m.size}
              isDisabled={!m.allowed}
              className="whitespace-nowrap"
              aria-label={
                m.allowed
                  ? `${MACHINE_LABEL[m.size]}: ${machineSpecs(m)}`
                  : `${MACHINE_LABEL[m.size]}: needs ${MACHINE_PLAN[m.size]}`
              }
            >
              {i > 0 && <ToggleButtonGroup.Separator />}
              <span title={machineSpecs(m)}>
                {MACHINE_LABEL[m.size]}
                {!m.allowed && (
                  <span className="cloud-machine-plan ml-1 text-muted">
                    {MACHINE_PLAN[m.size]}
                  </span>
                )}
              </span>
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
        {picked && (
          <span className="cloud-machine-specs text-xs text-muted">
            {machineSpecs(picked)}
          </span>
        )}
      </div>
      <span className="cloud-hint text-xs text-muted">{cloudHint(offer)}</span>
    </div>
  );
}
