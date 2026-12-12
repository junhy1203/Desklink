import { useState, type ComponentProps, type ReactNode } from "react";
import { Icon } from "./design";
import { GlassLayer, type GlassOptics } from "./components/liquid-glass/glass-layer";
import { GlassTabs } from "./components/liquid-glass/glass-tabs";

type Mark = ComponentProps<typeof Icon>["name"];
const dockOptics: GlassOptics = {
  bendMode: "bezel", bendDepth: .42, refraction: 1.8, rimShine: .74, cursorLight: false,
  dark: { tint: .36 },
};

export function DockGlass({ backdrop }: { backdrop: string }) {
  return <GlassLayer material="clear" backdrop={backdrop} tint={0.46} blur={3} swell={false} optics={dockOptics}/>;
}

export function ViewerDock<T extends string>({ pages, current, choose, account, label }: {
  pages: readonly (readonly [T, string, Mark])[]; current: T; choose: (page:T) => void; account?: ReactNode; label: string;
}) {
  return <div className="viewerDockGroup">
    <nav className="viewerDock" aria-label={label} data-glass-host="">
      <DockGlass backdrop=".viewerHome"/>
      <GlassTabs className="viewerDockTabs" aria-label="화면" size="lg" value={current} onValueChange={choose}
        options={pages.map(([value, label, icon]) => ({value, label, icon: <Icon name={icon} size={24}/> }))}/>
    </nav>
    <div className="viewerDockAccount">{account}</div>
  </div>;
}

export function SettingsBook({ groups }: { groups: readonly {
  id:string; name:string; icon:Mark; content:ReactNode;
}[] }) {
  const [selected, setSelected] = useState(groups[0].id);
  const [detail, setDetail] = useState(false);
  const active = groups.find(group => group.id === selected) || groups[0];
  return <div className="settingsBook" data-detail={detail}>
    <nav aria-label="설정 분류">{groups.map(group =>
      <button key={group.id} type="button" aria-current={group === active ? "page" : undefined}
        onClick={() => { setSelected(group.id); setDetail(true); }}><Icon name={group.icon} size={18}/>{group.name}<Icon name="next" size={14}/></button>)}</nav>
    <section className="settingsLeaf" aria-label={active.name}>
      <button className="settingsBack" type="button" onClick={() => setDetail(false)}><Icon name="next" size={16}/>설정 목록</button>
      <h2>{active.name}</h2>{active.content}
    </section>
  </div>;
}

