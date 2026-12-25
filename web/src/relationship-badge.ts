import { element } from './dom.ts';

/** Relationship evidence, not an identity or seller-verification mark. */
export function createRelationshipBadge(relation: { badge?: string | null; distance: number | null; description: string } | null | undefined) {
  if (!relation?.badge || relation.distance === null) return null;
  const badge = element('span', '✓', `relationship-badge relationship-${relation.badge}`);
  const label = `${relation.description} · ${relation.distance} ${relation.distance === 1 ? 'step' : 'steps'} from the network root. Based on loaded public follow lists.`;
  badge.title = label;
  badge.setAttribute('aria-label', label);
  badge.setAttribute('role', 'img');
  return badge;
}
