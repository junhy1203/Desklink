import type { ReactNode } from "react";
import { Icon } from "./design";
import { GlassPopover, GlassPopoverContent, GlassPopoverTitle, GlassPopoverTrigger } from "./components/liquid-glass/glass-popover";

export default function DeviceMenu({ device, children }: { device: string; children: ReactNode }) {
  return <GlassPopover tempo="quick">
    <GlassPopoverTrigger className="viewerGlassAction viewerGlassIcon viewerDeviceMore" aria-label={device + " 더보기"}><Icon name="more" size={17}/></GlassPopoverTrigger>
    <GlassPopoverContent over="edge" side="top" align="end" sideOffset={12} className="viewerActionPopover">
      <GlassPopoverTitle>{device}</GlassPopoverTitle>
      {children}
    </GlassPopoverContent>
  </GlassPopover>;
}
