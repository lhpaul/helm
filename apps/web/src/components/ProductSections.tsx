import { Link } from 'react-router-dom';

/** Switches between a product's board and its reviews (#174). */
export function ProductSections({ slug, active }: { slug: string; active: 'board' | 'reviews' }) {
  const base = `/products/${encodeURIComponent(slug)}`;
  const sections = [
    { id: 'board', label: 'Board', to: base },
    { id: 'reviews', label: 'Reviews', to: `${base}/reviews` },
  ];
  return (
    <nav aria-label="Product sections" className="flex gap-4 px-6 pt-4">
      {sections.map(({ id, label, to }) => (
        <Link
          key={id}
          to={to}
          aria-current={id === active ? 'page' : undefined}
          className={[
            'text-sm font-medium',
            id === active ? 'text-indigo-600' : 'text-gray-500 hover:text-gray-700',
          ].join(' ')}
        >
          {label}
        </Link>
      ))}
    </nav>
  );
}
