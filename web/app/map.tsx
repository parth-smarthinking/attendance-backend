'use client';
import { useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet-draw';

export interface Point { lat: number; lng: number }
export interface Fence { name?: string; geofence_type: string; center?: Point | null; radius_m?: number; polygon?: Point[] | null }

export default function AttendanceMap({ fences = [], points = [], mode, onPick, onDraw, focus }: {
  fences?: Fence[]; points?: Point[]; mode?: 'center' | 'polygon' | 'test';
  focus?: Point | null; onPick?: (point: Point) => void; onDraw?: (points: Point[]) => void;
}) {
  const node = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layers = useRef<L.FeatureGroup | null>(null);
  const handlers = useRef({ onPick, onDraw });
  handlers.current = { onPick, onDraw };

  useEffect(() => {
    if (!node.current) return;
    const instance = L.map(node.current, { scrollWheelZoom: false, zoomAnimation: false, fadeAnimation: false, markerZoomAnimation: false }).setView([23.03, 72.58], 13, { animate: false });
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(instance);
    layers.current = L.featureGroup().addTo(instance);
    map.current = instance;
    return () => { instance.stop(); instance.remove(); map.current = null; };
  }, []);

  useEffect(() => {
    const instance = map.current;
    if (!instance || !layers.current) return;
    layers.current.clearLayers();
    for (const fence of fences) {
      if (fence.geofence_type === 'CIRCLE' && fence.center) {
        L.circle(fence.center, { radius: fence.radius_m ?? 100, color: '#146d5e' }).addTo(layers.current);
      } else if (fence.polygon?.length) {
        L.polygon(fence.polygon, { color: '#146d5e' }).addTo(layers.current);
      }
    }
    for (const point of points) L.circleMarker(point, { radius: 6, color: '#ae5724' }).addTo(layers.current);
    const bounds = layers.current.getBounds();
    if (focus) instance.setView(focus, 16, { animate: false });
    else if (bounds.isValid()) instance.fitBounds(bounds, { padding: [25, 25], maxZoom: 17, animate: false });
  }, [fences, points, focus]);

  useEffect(() => {
    const instance = map.current;
    if (!instance || !mode) return;
    const pick = (event: L.LeafletMouseEvent) => handlers.current.onPick?.(event.latlng);
    if (mode !== 'polygon') {
      instance.on('click', pick);
      return () => { instance.off('click', pick); };
    }
    const control = new L.Control.Draw({
      draw: { polygon: { allowIntersection: false, showArea: true }, circle: false, circlemarker: false, marker: false, rectangle: false, polyline: false },
    });
    const draw: L.LeafletEventHandlerFn = (event) => {
      const polygon = (event as L.DrawEvents.Created).layer as L.Polygon;
      handlers.current.onDraw?.((polygon.getLatLngs()[0] as L.LatLng[]).map(({ lat, lng }) => ({ lat, lng })));
    };
    instance.addControl(control);
    instance.on(L.Draw.Event.CREATED, draw);
    return () => { if (map.current === instance) instance.removeControl(control); instance.off(L.Draw.Event.CREATED, draw); };
  }, [mode]);

  return <div className="map" ref={node} aria-label="Geofence and punch locations" />;
}
