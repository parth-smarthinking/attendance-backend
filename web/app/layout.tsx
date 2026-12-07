import type { Metadata } from 'next';
import 'leaflet/dist/leaflet.css';
import 'leaflet-draw/dist/leaflet.draw.css';
import './styles.css';

export const metadata: Metadata = { title: 'Attendance | Admin', description: 'Attendance administration' };
export default function Layout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
