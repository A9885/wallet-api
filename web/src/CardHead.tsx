import type { ReactNode } from 'react';
import Icon, { type IconName } from './Icon';

export default function CardHead({ icon, id, title, subtitle, children }: {
  icon: IconName; id: string; title: string; subtitle: string; children?: ReactNode;
}) {
  return (
    <div className="card-head">
      <span className="tile-icon"><Icon name={icon} size={22} /></span>
      <div className="card-titles">
        <h3 id={id}>{title}</h3>
        <p className="muted">{subtitle}</p>
      </div>
      {children}
    </div>
  );
}
