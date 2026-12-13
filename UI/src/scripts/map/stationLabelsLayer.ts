import mapboxgl from 'mapbox-gl';
import type { Feature, FeatureCollection, Point } from 'geojson';

const SOURCE_ID = 'motion-metro-stations-source';
const LAYER_ID = 'motion-metro-stations-labels';
const STATIONS_GEOJSON_URL = '/data/transit/ptv_metro_stations.geojson';

/**
 * Filters strictly for parent Metro Train stations (dropping lifts, concourses,
 * decision points, replacement bus stops, and tram stops) and merges each
 * station into a single centroid point.
 */
function buildUniqueStations(raw: FeatureCollection): FeatureCollection<Point> {
  const groups = new Map<
    string,
    { label: string; isInterchange: boolean; lngSum: number; latSum: number; count: number }
  >();

  for (const feature of raw.features) {
    if (feature.geometry?.type !== 'Point') continue;
    const props = feature.properties ?? {};

    if (props.mode && String(props.mode) !== 'Metro Train') continue;

    const stopName = String(props.stop_name ?? '').trim();
    const fullName = String(props.full_name ?? '').trim();

    const candidate = fullName.endsWith(' Station')
      ? fullName
      : stopName.endsWith(' Station')
        ? stopName
        : '';

    if (!candidate) continue;
    if (candidate.includes('/') || candidate.includes('#')) continue;

    const cleanLabel = candidate.replace(/\s+Station$/i, '').trim();
    const key = cleanLabel.toLowerCase();

    const [lng, lat] = feature.geometry.coordinates;
    const existing = groups.get(key);
    if (existing) {
      existing.lngSum += lng;
      existing.latSum += lat;
      existing.count += 1;
      existing.isInterchange = existing.isInterchange || Boolean(props.is_interchange);
    } else {
      groups.set(key, {
        label: cleanLabel,
        isInterchange: Boolean(props.is_interchange),
        lngSum: lng,
        latSum: lat,
        count: 1
      });
    }
  }

  const features: Feature<Point>[] = [];
  for (const station of groups.values()) {
    features.push({
      type: 'Feature',
      geometry: {
        type: 'Point',
        coordinates: [station.lngSum / station.count, station.latSum / station.count]
      },
      properties: {
        station_name: station.label,
        is_interchange: station.isInterchange
      }
    });
  }

  return { type: 'FeatureCollection', features };
}

/**
 * Renders one bold red label per Melbourne Metro train station above 3D buildings,
 * replacing Mapbox Standard's default gray transit labels.
 */
export class StationLabelsLayer {
  private stationData: FeatureCollection<Point> | null = null;
  private destroyed = false;

  private readonly handleStyleLoad = (): void => {
    if (!this.destroyed && this.stationData) {
      this.addLayers();
    }
  };

  constructor(private map: mapboxgl.Map) {
    this.map.on('style.load', this.handleStyleLoad);
    this.loadAndRender();
  }

  private async loadAndRender(): Promise<void> {
    try {
      const response = await fetch(STATIONS_GEOJSON_URL);
      if (!response.ok) return;
      const raw = (await response.json()) as FeatureCollection;
      this.stationData = buildUniqueStations(raw);

      if (this.destroyed) return;
      if (this.map.getStyle()) {
        this.addLayers();
      }
    } catch (err) {
      console.warn('[StationLabelsLayer] Failed to load station GeoJSON:', err);
    }
  }

  private hideBuiltInTransitLabels(): void {
    try {
      this.map.setConfigProperty('basemap', 'showTransitLabels', false);
    } catch {
      // Safe fallback for non-Standard Mapbox styles
    }
  }

  private addLayers(): void {
    if (!this.stationData || this.destroyed) return;

    this.hideBuiltInTransitLabels();

    if (!this.map.getSource(SOURCE_ID)) {
      this.map.addSource(SOURCE_ID, {
        type: 'geojson',
        data: this.stationData
      });
    }

    if (!this.map.getLayer(LAYER_ID)) {
      const isFlinders: mapboxgl.Expression = ['==', ['get', 'station_name'], 'Flinders Street'];

      const layerSpec: any = {
        id: LAYER_ID,
        type: 'symbol',
        slot: 'top',
        source: SOURCE_ID,
        minzoom: 10,
        layout: {
          'text-field': ['get', 'station_name'],
          'text-font': ['DIN Pro Bold', 'Arial Unicode MS Bold'],
          'text-size': [
            'interpolate',
            ['linear'],
            ['zoom'],
            10,
            ['case', isFlinders, 14, 11.5],
            14,
            ['case', isFlinders, 17, 14],
            17,
            ['case', isFlinders, 20, 16]
          ],
          'text-anchor': 'center',
          'text-allow-overlap': false,
          'text-ignore-placement': false,
          'symbol-sort-key': [
            'case',
            isFlinders,
            0,
            ['boolean', ['get', 'is_interchange'], false],
            1,
            2
          ]
        },
        paint: {
          'text-color': '#DC2626',
          'text-halo-color': '#FFFFFF',
          'text-halo-width': 2.5,
          'text-halo-blur': 0.3
        }
      };

      try {
        this.map.addLayer(layerSpec);
      } catch {
        const { slot, ...withoutSlot } = layerSpec;
        this.map.addLayer(withoutSlot);
      }
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.map.off('style.load', this.handleStyleLoad);
    try {
      if (this.map.getLayer(LAYER_ID)) this.map.removeLayer(LAYER_ID);
      if (this.map.getSource(SOURCE_ID)) this.map.removeSource(SOURCE_ID);
    } catch {
      // Safe catch if style is being torn down
    }
  }
}