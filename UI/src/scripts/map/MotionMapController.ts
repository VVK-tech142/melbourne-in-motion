import mapboxgl from 'mapbox-gl';
import { resolveRegionInFocus } from './regionResolver';
import { ReverseGeocodingService } from './reverseGeocoder';
import { dispatchStatus, dispatchRegion } from './eventBus';
import { UserMarkerManager } from './userMarker';
import { SearchMarkerManager } from './searchMarker';
import { TrainSimulationLayer } from './trainSimulationLayer';
import { RouteHighlightLayer } from './routeHighlightLayer';


import { StationLabelsLayer } from './stationLabelsLayer';


import { GeolocationTracker } from './geolocationTracker';
import { LocationCoordinator } from './locationCoordinator';
import { CameraController } from './cameraController';
import { createMotionMap, configureDefault3DAtmosphere, configureOrbitControls } from './mapLifecycle';
import { MotionNavigationControl } from './MotionNavigationControl';
import { suppressBenignMapboxWarnings } from './suppressBenignWarnings';
import { MAPBOX_STYLES, getThemeSettings } from '../settings/themeManager';
import { isMobileViewport, MOBILE_SHEET_RATIO } from './panelLayout';
import type { ThemeChangeEventDetail, GestureChangeEventDetail } from '../../types/events';

export { MotionNavigationControl };

// Orchestrates the Mapbox GL map, GPS tracking, and region-in-focus detection.
// The heavy lifting lives in mapLifecycle.ts (map setup), locationCoordinator.ts
// (GPS → telemetry → marker), and cameraController.ts (perspective/flyTo) —
// this class just wires them together.
export class MotionMapController {
  private map: mapboxgl.Map | null = null;
  private markerManager: UserMarkerManager | null = null;
  private searchMarkerManager: SearchMarkerManager | null = null;
  private trainSimLayer: TrainSimulationLayer | null = null;
  private routeHighlightLayer: RouteHighlightLayer | null = null;

  private stationLabelsLayer: StationLabelsLayer | null = null;


  private lastSearchCoords: [number, number] | null = null;
  private camera = new CameraController(() => this.map);
  private geocoder = new ReverseGeocodingService();
  private geoTracker = new GeolocationTracker({
    onUpdate: (pos, isFirstFix) => this.locationCoordinator.handleUpdate(pos, isFirstFix),
    onError: (err) => this.locationCoordinator.handleError(err),
    onUnsupported: () => {
      dispatchStatus({ state: 'gps_unsupported', message: 'GPS Accuracy: Unavailable' });
      this.locationCoordinator.emitDefault();
    }
  });
  private locationCoordinator = new LocationCoordinator(
    () => this.markerManager,
    (coords) => this.camera.flyTo(coords, 16.5, 60)
  );
  private token = '';
  private currentRegion = '';
  private currentStyleUrl = '';
  private regionDebounceTimer: ReturnType<typeof setTimeout> | null = null;


  private onThemeChange = (e: Event) => {
    const settings = (e as CustomEvent<ThemeChangeEventDetail>).detail?.settings;
    if (settings && this.map) {
      const targetStyleUrl = MAPBOX_STYLES[settings.mapStyle]?.url || 'mapbox://styles/mapbox/standard';
      if (this.currentStyleUrl && this.currentStyleUrl !== targetStyleUrl) {
        this.currentStyleUrl = targetStyleUrl;
        this.map.setStyle(targetStyleUrl);
      } else {
        this.currentStyleUrl = targetStyleUrl;
        configureDefault3DAtmosphere(this.map, settings);
      }
    }
  };

  private onGestureChange = (e: Event) => {
    const settings = (e as CustomEvent<GestureChangeEventDetail>).detail?.settings;
    if (settings && this.map) {
      configureOrbitControls(this.map, settings);
    }
  };

  private onSidebarToggle = (e: Event) => {
    const isOpen = (e as CustomEvent<{ isOpen: boolean }>).detail?.isOpen;
    if (!this.map) return;
    const isDesktop = !isMobileViewport();
    const leftPadding = isDesktop && isOpen ? 480 : 0;
    const rightPadding =
      isDesktop &&
      typeof document !== 'undefined' &&
      Boolean(document.getElementById('vehicle-panel')?.classList.contains('translate-x-0'))
        ? 300
        : 0;
    // On mobile the explorer is a bottom sheet covering the golden-ratio
    // portion of the screen, so pad the camera up instead of sideways.
    const bottomPadding = !isDesktop && isOpen && typeof window !== 'undefined' ? Math.round(window.innerHeight * MOBILE_SHEET_RATIO) : 0;
    // Passing padding alone only updates the viewport metadata — it doesn't
    // move the camera. Re-asserting the current center alongside it is what
    // makes Mapbox actually pan so that point lands in the remaining space.
    this.map.easeTo({
      center: this.map.getCenter(),
      padding: { left: leftPadding, right: rightPadding, top: 0, bottom: bottomPadding },
      duration: 350
    });
  };

  private onVehiclePanelToggle = (e: Event) => {
    const isOpen = (e as CustomEvent<{ isOpen: boolean }>).detail?.isOpen;
    if (!this.map) return;
    const isDesktop = !isMobileViewport();
    const rightPadding = isDesktop && isOpen ? 300 : 0;
    const leftPadding =
      isDesktop &&
      typeof document !== 'undefined' &&
      Boolean(document.getElementById('transit-explorer-panel')?.classList.contains('translate-x-0'))
        ? 480
        : 0;
    const bottomPadding = !isDesktop && isOpen && typeof window !== 'undefined' ? Math.round(window.innerHeight * MOBILE_SHEET_RATIO) : 0;
    this.map.easeTo({
      center: this.map.getCenter(),
      padding: { left: leftPadding, right: rightPadding, top: 0, bottom: bottomPadding },
      duration: 350
    });
  };

  init(containerId: string, initialToken?: string): void {
    suppressBenignMapboxWarnings();

    this.token =
      initialToken || localStorage.getItem('motion_mapbox_token') || (import.meta.env?.PUBLIC_MAPBOX_TOKEN as string) || '';

    if (!this.token || this.token.includes('replace_me')) {
      console.warn('[MotionMap] No valid Mapbox token provided. Prompting setup.');
      dispatchStatus({ state: 'needs_token', message: 'Mapbox Access Token Required' });
      return;
    }

    mapboxgl.accessToken = this.token;

    try {
      this.map = createMotionMap(containerId, {
        onReady: () => {
          this.updateRegionInFocus();
          this.camera.syncPitchState();
          dispatchStatus({ state: 'ready', message: 'GPS Accuracy: ±15m' });
        },
        onStyleLoad: () => this.updateRegionInFocus(),
        onMove: () => {
          this.scheduleRegionUpdate();
          this.camera.syncPitchState();
        },
        onMoveEnd: () => {
          this.updateRegionInFocus();
          this.camera.syncPitchState();
        },
        onPitch: () => this.camera.syncPitchState()
      });
      this.markerManager = new UserMarkerManager(this.map, () => this.flyToUser());
      this.searchMarkerManager = new SearchMarkerManager(this.map, () => {
        if (this.lastSearchCoords) {
          this.camera.flyTo(this.lastSearchCoords, 17.0, 62);
        }
      });
      this.trainSimLayer = new TrainSimulationLayer(this.map);
      this.trainSimLayer.start();
      this.routeHighlightLayer = new RouteHighlightLayer(this.map);

      this.trainSimLayer = new TrainSimulationLayer(this.map);
      this.trainSimLayer.start();
      this.routeHighlightLayer = new RouteHighlightLayer(this.map);
      this.stationLabelsLayer = new StationLabelsLayer(this.map);

      this.map.on('click', (e) => {
        if (Date.now() - ((window as any).__lastVehicleClickTime || 0) < 200) {
          return;
        }

        const bbox: [mapboxgl.PointLike, mapboxgl.PointLike] = [
          [e.point.x - 12, e.point.y - 12],
          [e.point.x + 12, e.point.y + 12]
        ];
        const hitFeatures = this.map?.queryRenderedFeatures(bbox, {
          layers: ['motion-train-sim-layer'].filter((id) => this.map?.getLayer(id))
        });
        if (hitFeatures && hitFeatures.length > 0) {
          return;
        }

        window.dispatchEvent(new CustomEvent('motion:map-empty-click'));
      });

      window.addEventListener('motion:theme-change', this.onThemeChange);
      window.addEventListener('motion:gesture-change', this.onGestureChange);
      window.addEventListener('motion:sidebar-toggle', this.onSidebarToggle);
      window.addEventListener('motion:vehicle-panel-toggle', this.onVehiclePanelToggle);

      dispatchStatus({ state: 'gps_acquiring', message: 'GPS Accuracy: Acquiring...' });
      this.geoTracker.start();
    } catch (err: any) {
      console.error('[MotionMap] Initialization error:', err);
      dispatchStatus({ state: 'error', message: err?.message || 'Failed to initialize map' });
    }
  }

  private scheduleRegionUpdate(): void {
    if (this.regionDebounceTimer) clearTimeout(this.regionDebounceTimer);
    this.regionDebounceTimer = setTimeout(() => {
      this.regionDebounceTimer = null;
      this.updateRegionInFocus();
    }, 350);
  }

  async updateRegionInFocus(): Promise<void> {
    if (!this.map) return;
    const center = this.map.getCenter();
    const zoom = this.map.getZoom();
    const fallbackRegion = resolveRegionInFocus(center.lng, center.lat, zoom);

    if (zoom < 10.0) {
      if (fallbackRegion && fallbackRegion !== this.currentRegion) {
        this.currentRegion = fallbackRegion;
        dispatchRegion(fallbackRegion);
      }
      return;
    }

    try {
      const resolved = await this.geocoder.resolveLocation(
        center.lng,
        center.lat,
        zoom,
        fallbackRegion
      );

      if (resolved && resolved !== this.currentRegion) {
        this.currentRegion = resolved;
        dispatchRegion(resolved);
      }
    } catch {
      if (fallbackRegion && fallbackRegion !== this.currentRegion) {
        this.currentRegion = fallbackRegion;
        dispatchRegion(fallbackRegion);
      }
    }
  }

  updateToken(newToken: string): void {
    const trimmed = newToken.trim();
    if (!trimmed) return;
    localStorage.setItem('motion_mapbox_token', trimmed);
    this.token = trimmed;
    if (this.map) {
      this.trainSimLayer?.destroy();
      this.map.remove();
      this.map = null;
    }
    this.init('map', trimmed);
  }

  flyToUser(): void {
    if (!this.map) return;
    const loc = this.locationCoordinator.lastLocation;
    if (loc) {
      this.camera.flyTo([loc.longitude, loc.latitude], 17.0, 62);
    } else {
      this.geoTracker.start();
    }
  }

  flyTo(coords: [number, number], zoom = 16.5, pitch = 60, customPadding?: mapboxgl.PaddingOptions, bearing?: number, duration = 2200): void {
    if (!this.map) return;
    this.camera.flyTo(coords, zoom, pitch, customPadding, bearing, duration);
  }

  setSearchTarget(coords: [number, number], title: string, subtitle?: string): void {
    if (!this.map) return;
    this.lastSearchCoords = coords;
    this.searchMarkerManager?.render(coords, title, subtitle);
    this.camera.flyTo(coords, 17.0, 62);
  }

  clearSearchTarget(): void {
    this.lastSearchCoords = null;
    this.searchMarkerManager?.remove();
  }

  highlightRoute(featureCollection: GeoJSON.FeatureCollection, color: string, skipCameraFit = false): void {
    if (!this.map) return;
    this.routeHighlightLayer?.render(featureCollection, color, skipCameraFit);
  }

  clearRouteHighlight(): void {
    this.routeHighlightLayer?.clear();
  }

  toggle3D(): boolean {
    return this.camera.toggle();
  }

  setPerspective(enable3D: boolean): boolean {
    return this.camera.setPerspective(enable3D);
  }

  destroy(): void {
    window.removeEventListener('motion:theme-change', this.onThemeChange);
    window.removeEventListener('motion:gesture-change', this.onGestureChange);
    window.removeEventListener('motion:sidebar-toggle', this.onSidebarToggle);
    window.removeEventListener('motion:vehicle-panel-toggle', this.onVehiclePanelToggle);
    this.geoTracker.stop();
    if (this.regionDebounceTimer) clearTimeout(this.regionDebounceTimer);
    this.geocoder.cancel();
    this.markerManager?.remove();
    this.searchMarkerManager?.remove();
    this.trainSimLayer?.destroy();
    this.routeHighlightLayer?.destroy();

    this.trainSimLayer?.destroy();
    this.routeHighlightLayer?.destroy();
    this.stationLabelsLayer?.destroy();

    this.map?.remove();
    this.map = null;
  }
}

