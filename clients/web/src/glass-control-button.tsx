import type { ComponentPropsWithRef } from "react";
import { GlassLayer, type GlassMaterial, type GlassOptics } from "./components/liquid-glass/glass-layer";

export function GlassControlButton({ children, className = "", type = "button", material = "tinted", optics, ...props }:
  ComponentPropsWithRef<"button"> & {material?: GlassMaterial; optics?: GlassOptics}) {
  return <button {...props} type={type} className={`glassControlButton ${className}`} data-glass-host="">
    <GlassLayer material={material} tint={material === "clear" ? 0.52 : undefined} swell={false} optics={optics}/>
    {children}
  </button>;
}
