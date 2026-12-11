import { useState, type ComponentProps, type ReactNode } from "react";
import { Icon, Logo } from "./design";
import { Lens } from "./glass";

type Mark = ComponentProps<typeof Icon>["name"];

export function AppBar<T extends string>({ pages, current, choose, account, label }: {
  pages: readonly (readonly [T, string, Mark])[]; current: T; choose: (page:T) => void; account?: ReactNode; label: string;
}) {
  return <header className="appBar">
    <div className="wordmark"><Logo size={33}/><span>Desklink</span></div>
    <nav className="appRoutes" aria-label={label}>
      {pages.map(([id, name, icon]) => <button key={id} type="button" aria-current={id === current ? "page" : undefined}
        onClick={() => choose(id)}>{id === current && <i className="routeMaterial" aria-hidden="true" data-glass-host=""><Lens backdrop=".appBar"/></i>}
        <Icon name={icon} size={17}/><span>{name}</span></button>)}
    </nav>
    <div className="accountSlot">{account}</div>
  </header>;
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

