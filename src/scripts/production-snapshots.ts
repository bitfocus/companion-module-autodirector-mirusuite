import type Backend from '../api/backend.js'
import type { components } from '../api/openapi.js'
import type { Store } from './store.js'

type Schemas = components['schemas']
export type ProductionSnapshot = 'ambient' | 'presentation' | 'edl' | 'unreachable'

/**
 * The GUI stream tells us when these four endpoint snapshots need to be fetched again.
 * The /api/state stream carries audio activity and Person Distributor data directly,
 * so those snapshots live in Store's live state cache.
 */
export class ProductionSnapshots {
	ambient?: Schemas['AmbientModeStatus']
	edl?: Schemas['EdlRecordingStatus']
	unreachable?: Schemas['UnreachablePreset'][]
	presentation = new Map<number, Schemas['PresentationVideoOverride']>()
	private requests = new Map<ProductionSnapshot, object>()

	clear(): void {
		this.requests.clear()
		this.ambient = undefined
		this.edl = undefined
		this.unreachable = undefined
		this.presentation.clear()
	}

	async refresh(store: Store, backend: Backend, kind: ProductionSnapshot): Promise<void> {
		const request = {}
		this.requests.set(kind, request)
		const current = () => this.requests.get(kind) === request
		switch (kind) {
			case 'ambient': {
				const value = await backend.loadAmbientMode()
				if (current()) this.ambient = value
				break
			}
			case 'edl': {
				const value =
					store.getSwitcherState().connectionStatus === 'CONNECTED' ? await backend.loadEdlRecording() : undefined
				if (current()) this.edl = value
				break
			}
			case 'unreachable': {
				const value = await backend.loadUnreachablePresets()
				if (current()) this.unreachable = value
				break
			}
			case 'presentation': {
				const values = await Promise.all(
					store
						.getDevices()
						.flatMap(({ id, components }) =>
							id !== undefined && components?.presentationAutoCut
								? [backend.loadPresentationOverride(id).then((value) => [id, value] as const)]
								: [],
						),
				)
				if (current()) this.presentation = new Map(values.flatMap(([id, value]) => (value ? [[id, value]] : [])))
				break
			}
		}
	}
}
