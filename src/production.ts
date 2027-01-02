import {
	combineRgb,
	type CompanionActionDefinitions,
	type CompanionFeedbackDefinitions,
	type DropdownChoice,
	type JsonValue,
} from '@companion-module/base'
import type { MiruSuiteModuleInstance } from './main.js'
import type { ActionSchemas, FeedbackSchemas } from './instance-types.js'
import type { ProductionSnapshot } from './scripts/production-snapshots.js'
import { action, button, feedback, type CategorizedPresets } from './presets/helpers.js'
import { createDeviceOptions } from './scripts/helpers.js'

const ambientModes = [
	{ id: 'AUTO', label: 'Follow Playout' },
	{ id: 'FORCE_ON', label: 'Force On' },
	{ id: 'FORCE_OFF', label: 'Force Off' },
] as const
const presentationModes = [
	{ id: 'forced', label: 'Forced' },
	{ id: 'suspended', label: 'Suspended' },
	{ id: 'auto', label: 'Auto' },
]
type ProductionRefresh = ProductionSnapshot | 'audio' | 'distributor'
const statuses: ProductionRefresh[] = ['ambient', 'presentation', 'edl', 'unreachable', 'audio', 'distributor']

export const productionFeedbacks = [
	'ambientMode',
	'presentationOverride',
	'edlRecording',
	'audioActivity',
	'presetUnreachable',
	'redistributionPending',
	'manualAssignment',
] as const

export async function refreshProduction(
	self: MiruSuiteModuleInstance,
	...kinds: ProductionRefresh[]
): Promise<boolean> {
	const backend = self.backend
	const production = self.store.productionSnapshots
	if (!backend || !production || typeof backend.loadAmbientMode !== 'function') return false
	const previous = [!!production.ambient, !!production.edl, ...production.presentation.keys()].join(',')
	const results = await Promise.allSettled(
		(kinds.length ? kinds : statuses).map(async (kind) => {
			if (kind === 'audio') return self.store.refreshAudioActivity(backend)
			if (kind === 'distributor') return self.store.refreshPersonDistributors(backend)
			return production.refresh(self.store, backend, kind)
		}),
	)
	for (const result of results) {
		if (result.status === 'rejected')
			self.log('warn', 'Could not refresh MiruSuite production state: ' + String(result.reason))
	}
	return previous !== [!!production.ambient, !!production.edl, ...production.presentation.keys()].join(',')
}

function dropdown<Id extends string>(id: Id, label: string, options: readonly DropdownChoice[]) {
	const choices = options.length ? [...options] : [{ id: -1, label: 'Unavailable' }]
	return { type: 'dropdown' as const, id, label, choices, default: choices[0].id }
}

function distributorState(self: MiruSuiteModuleInstance, distributorId: number) {
	if (!self.store.getDeviceById(distributorId)?.components?.personDistributor) return undefined
	const state = self.store.getLiveState('personDistributor', distributorId)
	return state?.target === 'personDistributor' ? state : undefined
}

function singleProposal(state: ReturnType<typeof distributorState>, cameraId: number) {
	const matching = state?.pending?.filter((item) => item.deviceId === cameraId)
	const proposal = matching?.length === 1 ? matching[0] : undefined
	return proposal?.personId === undefined ? undefined : { ...proposal, personId: proposal.personId }
}

type RedistributionProposal = NonNullable<ReturnType<typeof singleProposal>>
// Actions validate the proposal whose subject was last sent to Companion.
const publishedProposals = new WeakMap<
	MiruSuiteModuleInstance,
	{ generation: number; proposals: ReadonlyMap<string, RedistributionProposal> }
>()

export function publishRedistributionProposals(
	self: MiruSuiteModuleInstance,
	proposals: ReadonlyMap<string, RedistributionProposal>,
): void {
	publishedProposals.set(self, { generation: self.store.liveStateGeneration, proposals })
}

function presentationState(self: MiruSuiteModuleInstance, id: number) {
	const state = self.store.productionSnapshots?.presentation.get(id)
	return state ? (state.override ? (state.available ? 'forced' : 'suspended') : 'auto') : ''
}

function distributorCameras(self: MiruSuiteModuleInstance) {
	return self.store.getDevices().flatMap((device) =>
		device.id === undefined || !device.components?.personDistributor
			? []
			: (device.components.personDistributor.distributedDeviceIds ?? []).flatMap((cameraId) => {
					const camera = self.store.getDeviceById(cameraId)
					return camera ? [{ distributorId: device.id!, cameraId, name: camera.name ?? 'Camera ' + cameraId }] : []
				}),
	)
}

// anyLabel adds the -1 choice, meaning any camera of the distributor (used by the distributor's status key).
function distributorOptions(self: MiruSuiteModuleInstance, anyLabel?: string) {
	const cameras = new Set(distributorCameras(self).map(({ cameraId }) => cameraId))
	const cameraChoices = createDeviceOptions(
		self.store.getDevices().filter(({ id }) => id !== undefined && cameras.has(id)),
	)
	return [
		dropdown(
			'distributorId',
			'Person Distributor',
			createDeviceOptions(self.store.getDevices().filter(({ components }) => !!components?.personDistributor)),
		),
		dropdown(
			'deviceId',
			'Camera',
			anyLabel === undefined ? cameraChoices : [{ id: -1, label: anyLabel }, ...cameraChoices],
		),
	]
}

async function updateProduction(self: MiruSuiteModuleInstance, status: ProductionRefresh) {
	await refreshProduction(self, status)
	self.updateVariableValues()
	self.checkFeedbacks(...productionFeedbacks)
}

const redistributionInFlight = new WeakMap<MiruSuiteModuleInstance, Set<string>>()
const edlCommandInFlight = new WeakSet<MiruSuiteModuleInstance>()
const pendingStyle = { bgcolor: combineRgb(255, 204, 0), color: combineRgb(0, 0, 0) }

async function decide(
	self: MiruSuiteModuleInstance,
	distributorId: number,
	requestedCameraId: number,
	confirm: boolean,
) {
	const backend = self.backend
	const store = self.store
	const projectId = store.getActiveProject()?.id
	const generation = store.liveStateGeneration
	const pending = distributorState(self, distributorId)?.pending ?? []
	// The status key acts only on the single pending proposal; with several, the camera keys choose.
	const cameraId = requestedCameraId === -1 && pending.length === 1 ? pending[0].deviceId : requestedCameraId
	if (cameraId === undefined || cameraId === -1) {
		const message =
			pending.length === 0
				? 'no redistribution is pending'
				: `${pending.length} redistributions are pending; press the key of the camera you want to decide`
		return self.log(
			'info',
			`Person Distributor ${distributorId}: ${confirm ? 'confirm' : 'dismiss'} skipped, ${message}`,
		)
	}
	const key = distributorPrefix(distributorId, cameraId)
	const published = publishedProposals.get(self)
	const proposal = published?.generation === generation ? published.proposals.get(key) : undefined
	if (!backend || store.projectRefreshes || self.connectionState !== 'Connected') {
		return self.log(
			'warn',
			`Person Distributor ${distributorId}: redistribution command ignored, MiruSuite is not connected`,
		)
	}
	if (!proposal) {
		return self.log(
			'info',
			`Person Distributor ${distributorId}: no current proposal for camera ${cameraId}; press again after its key shows the subject`,
		)
	}
	const inFlight = redistributionInFlight.get(self) ?? new Set<string>()
	if (inFlight.has(key)) return
	redistributionInFlight.set(self, inFlight)
	inFlight.add(key)
	try {
		const fresh = await backend.loadPersonDistributor(distributorId)
		const candidate = singleProposal(fresh, cameraId)
		const observed = singleProposal(distributorState(self, distributorId), cameraId)
		if (
			self.backend !== backend ||
			store.liveStateGeneration !== generation ||
			self.store.getActiveProject()?.id !== projectId ||
			self.connectionState !== 'Connected'
		)
			return
		if (
			candidate?.personId !== proposal.personId ||
			candidate?.kind !== proposal.kind ||
			observed?.personId !== proposal.personId ||
			observed?.kind !== proposal.kind
		)
			return
		await backend.decideRedistribution(distributorId, cameraId, proposal.personId, confirm)
	} finally {
		try {
			if (self.backend === backend && store.liveStateGeneration === generation)
				await updateProduction(self, 'distributor')
		} finally {
			inFlight.delete(key)
		}
	}
}

export function productionActions(
	self: MiruSuiteModuleInstance,
): CompanionActionDefinitions<
	Pick<
		ActionSchemas,
		'setAmbientMode' | 'setPresentationOverride' | 'setEdlRecording' | 'decideRedistribution' | 'releaseAssignment'
	>
> {
	const sources = createDeviceOptions(
		self.store.getDevices().filter(({ components }) => !!components?.presentationAutoCut),
	)
	const distributor = distributorOptions(self)
	return {
		setAmbientMode: {
			name: 'AutoCut: Set Ambient Mode',
			options: [dropdown('mode', 'Mode', ambientModes)],
			callback: async ({ options }) => {
				const backend = self.backend
				const mode = options.mode
				if (
					!backend ||
					!self.store.productionSnapshots.ambient ||
					(mode !== 'AUTO' && mode !== 'FORCE_ON' && mode !== 'FORCE_OFF')
				)
					return
				await backend.setAmbientMode(mode)
				await updateProduction(self, 'ambient')
			},
		},
		setPresentationOverride: {
			name: 'AutoCut: Set Presentation Video Override',
			options: [
				dropdown('deviceId', 'Presentation source', sources),
				dropdown('mode', 'Mode', [
					{ id: 'force', label: 'Force Video' },
					{ id: 'clear', label: 'Clear Override' },
					{ id: 'toggle', label: 'Toggle Override' },
				]),
			],
			callback: async ({ options }) => {
				const deviceId = Number(options.deviceId)
				const backend = self.backend
				const status = self.store.productionSnapshots.presentation.get(deviceId)
				if (!backend || !status || !self.store.getDeviceById(deviceId)?.components?.presentationAutoCut) return
				const mode = options.mode
				if (mode !== 'force' && mode !== 'clear' && mode !== 'toggle') return
				const force = mode === 'force' || (mode === 'toggle' && !status.override)
				if (force && !status.available) return
				await backend.setPresentationOverride(deviceId, force)
				await updateProduction(self, 'presentation')
			},
		},
		setEdlRecording: {
			name: 'Switcher: Set EDL Recording',
			options: [
				dropdown('mode', 'Mode', [
					{ id: 'start', label: 'Start EDL' },
					{ id: 'stop', label: 'Stop EDL' },
				]),
			],
			callback: async ({ options }) => {
				const backend = self.backend
				const mode = options.mode
				if (mode !== 'start' && mode !== 'stop') return self.log('warn', `EDL: unknown mode "${String(mode)}"`)
				if (!backend || self.connectionState !== 'Connected') {
					return self.log('warn', `EDL ${mode} ignored: MiruSuite is not connected`)
				}
				if (self.store.getSwitcherState().connectionStatus !== 'CONNECTED') {
					return self.log('warn', `EDL ${mode} ignored: the switcher is not connected in MiruSuite`)
				}
				if (edlCommandInFlight.has(self)) {
					return self.log('info', `EDL ${mode} ignored: a previous EDL command is still running`)
				}
				edlCommandInFlight.add(self)
				const start = mode === 'start'
				try {
					// Read the state at press time: the cached snapshot may be missing or stale.
					await refreshProduction(self, 'edl')
					const recording = self.store.productionSnapshots.edl?.recording
					if (recording === start) {
						return self.log(
							'info',
							`EDL ${mode} skipped: MiruSuite already reports recording ${recording ? 'on' : 'off'}`,
						)
					}
					if (recording === undefined) {
						self.log('warn', `MiruSuite did not report an EDL recording state; sending EDL ${mode} anyway`)
					}
					self.log('info', `Sending EDL ${mode} to MiruSuite`)
					const status = await backend.setEdlRecording(start)
					if (status) self.store.productionSnapshots.edl = status
					const edl = self.store.productionSnapshots.edl
					self.log('info', `EDL ${mode} accepted: recording ${String(edl?.recording)}, file ${edl?.filename ?? 'none'}`)
				} catch (error) {
					self.log('error', `EDL ${mode} failed: ${String(error)}`)
				} finally {
					try {
						if (self.backend === backend) await updateProduction(self, 'edl')
					} finally {
						edlCommandInFlight.delete(self)
					}
				}
			},
		},
		decideRedistribution: {
			name: 'Person Distributor: Confirm or Dismiss Redistribution',
			options: [
				...distributorOptions(self, 'Only pending redistribution'),
				dropdown('mode', 'Decision', [
					{ id: 'confirm', label: 'Confirm' },
					{ id: 'dismiss', label: 'Dismiss' },
				]),
			],
			callback: async ({ options }) => {
				if (options.mode !== 'confirm' && options.mode !== 'dismiss') return
				await decide(self, Number(options.distributorId), Number(options.deviceId), options.mode === 'confirm')
			},
		},
		releaseAssignment: {
			name: 'Person Distributor: Release Manual Assignment',
			options: distributor,
			callback: async ({ options }) => {
				const distributorId = Number(options.distributorId)
				const cameraId = Number(options.deviceId)
				const backend = self.backend
				if (
					!backend ||
					self.store.projectRefreshes ||
					self.connectionState !== 'Connected' ||
					!distributorState(self, distributorId)?.cameras?.some(
						(camera) => camera.deviceId === cameraId && camera.role === 'MANUAL',
					)
				)
					return
				try {
					await backend.releaseManualAssignment(distributorId, cameraId)
				} finally {
					await updateProduction(self, 'distributor')
				}
			},
		},
	}
}

function audioActivity(self: MiruSuiteModuleInstance) {
	const state = self.store.getLiveState('audioActivity')
	return state?.target === 'audioActivity' ? state : undefined
}

export function productionFeedbackDefinitions(
	self: MiruSuiteModuleInstance,
): CompanionFeedbackDefinitions<Pick<FeedbackSchemas, (typeof productionFeedbacks)[number]>> {
	const devices = createDeviceOptions(self.store.getDevices())
	const camera = dropdown('deviceId', 'Device', devices)
	const distributor = distributorOptions(self)
	const style = { bgcolor: combineRgb(0, 128, 0), color: combineRgb(255, 255, 255) }
	const base = { type: 'boolean' as const, defaultStyle: style }
	return {
		ambientMode: {
			...base,
			name: 'AutoCut: Ambient Mode',
			options: [
				dropdown('mode', 'State', [
					...ambientModes,
					{ id: 'active', label: 'Active' },
					{ id: 'interrupted', label: 'Interrupted' },
				]),
			],
			callback: ({ options }) => {
				const state = self.store.productionSnapshots?.ambient
				if (!state) return false
				if (options.mode === 'active') return state.active
				if (options.mode === 'interrupted') return state.interrupted
				return state.override === options.mode
			},
		},
		presentationOverride: {
			...base,
			name: 'AutoCut: Presentation Video Override',
			options: [camera, dropdown('mode', 'State', presentationModes)],
			callback: ({ options }) => presentationState(self, Number(options.deviceId)) === options.mode,
		},
		edlRecording: {
			...base,
			name: 'Switcher: EDL Recording',
			options: [],
			callback: () => self.store.productionSnapshots?.edl?.recording === true,
		},
		audioActivity: {
			...base,
			name: 'Audio: Speaking or Playing',
			options: [
				camera,
				dropdown('mode', 'Activity', [
					{ id: 'speaking', label: 'Microphone Speaking' },
					{ id: 'playing', label: 'Playout Playing' },
				]),
			],
			callback: ({ options }) => {
				const state = audioActivity(self)
				const id = Number(options.deviceId)
				return options.mode === 'playing'
					? state?.playoutChannels.find((item) => item.deviceId === id)?.playing === true
					: state?.microphones.find((item) => item.deviceId === id)?.speaking === true
			},
		},
		presetUnreachable: {
			...base,
			name: 'Camera: Preset Unreachable',
			options: [
				dropdown(
					'preset',
					'Saved preset',
					(self.store.getPresets?.() ?? []).flatMap((preset) =>
						preset.id === undefined ? [] : [{ id: preset.id, label: preset.name ?? String(preset.id) }],
					),
				),
				dropdown('deviceId', 'Camera', [{ id: -1, label: 'Any camera in preset' }, ...devices]),
			],
			callback: ({ options }) =>
				self.store.productionSnapshots?.unreachable?.some(
					(entry) =>
						entry.presetId === Number(options.preset) &&
						(Number(options.deviceId ?? -1) === -1 || entry.deviceId === Number(options.deviceId)),
				) === true,
		},
		redistributionPending: {
			...base,
			defaultStyle: pendingStyle,
			name: 'Person Distributor: Redistribution Pending',
			options: distributorOptions(self, 'Any camera'),
			callback: ({ options }) =>
				distributorState(self, Number(options.distributorId))?.pending?.some(
					(proposal) => Number(options.deviceId) === -1 || proposal.deviceId === Number(options.deviceId),
				) === true,
		},
		manualAssignment: {
			...base,
			name: 'Person Distributor: Manual Assignment',
			options: distributor,
			callback: ({ options }) =>
				distributorState(self, Number(options.distributorId))?.cameras?.some(
					(item) => item.deviceId === Number(options.deviceId) && item.role === 'MANUAL',
				) === true,
		},
	}
}

function distributorPrefix(distributorId: number, cameraId: number) {
	return 'distributor_' + distributorId + '_camera_' + cameraId
}

export function productionVariables(self: MiruSuiteModuleInstance): {
	definitions: Record<string, { name: string }>
	values: Record<string, JsonValue>
	proposals: ReadonlyMap<string, RedistributionProposal>
} {
	const definitions: Record<string, { name: string }> = {}
	const values: Record<string, JsonValue> = {}
	const proposals = new Map<string, RedistributionProposal>()
	function variable(id: string, name: string, value: JsonValue | undefined) {
		definitions[id] = { name }
		values[id] = value ?? ''
	}
	const production = self.store.productionSnapshots
	const ambient = production?.ambient
	variable('ambient_active', 'Ambient shots active', ambient?.active)
	variable('ambient_override', 'Ambient mode override', ambient?.override)
	variable('ambient_interrupted', 'Ambient mode interrupted', ambient?.interrupted)
	variable(
		'ambient_status',
		'Ambient mode status',
		ambient && (ambient.interrupted ? 'Interrupted' : ambient.active ? 'Active' : 'Inactive'),
	)
	variable('edl_recording', 'EDL recording', production?.edl?.recording)
	variable('edl_filename', 'EDL filename', production?.edl?.filename)
	const audio = audioActivity(self)
	const videoIds = new Set(self.store.getVideoDevices().map(({ id }) => id))
	for (const { id, name, components } of self.store.getDevices()) {
		if (id === undefined) continue
		const prefix = 'device_' + id
		const label = (name ?? 'Device ' + id) + ': '
		if (components?.presentationAutoCut)
			variable(prefix + '_presentation_override', label + 'Presentation override', presentationState(self, id))
		if (components?.audioAutoCut)
			variable(
				prefix + '_speaking',
				label + 'Microphone speaking',
				audio?.microphones.find((item) => item.deviceId === id)?.speaking,
			)
		if (components?.playoutAutoCut)
			variable(
				prefix + '_playing',
				label + 'Playout playing',
				audio?.playoutChannels.find((item) => item.deviceId === id)?.playing,
			)
		if (components?.personDistributor)
			variable(
				'distributor_' + id + '_pending_count',
				label + 'Redistributions pending',
				distributorState(self, id)?.pending?.length,
			)
		if (videoIds.has(id))
			variable(
				prefix + '_preset_warning',
				label + 'Preset recall warnings',
				production?.unreachable
					?.filter((item) => item.deviceId === id)
					.map((item) => item.message)
					.join('\n'),
			)
	}
	for (const { distributorId, cameraId, name } of distributorCameras(self)) {
		const state = distributorState(self, distributorId)
		const prefix = distributorPrefix(distributorId, cameraId)
		const proposal = singleProposal(state, cameraId)
		if (proposal) proposals.set(prefix, proposal)
		const label = name + ' (Distributor ' + distributorId + '): '
		const hasMultiple = (state?.pending?.filter((item) => item.deviceId === cameraId).length ?? 0) > 1
		variable(prefix + '_role', label + 'Role', state?.cameras?.find((item) => item.deviceId === cameraId)?.role)
		variable(
			prefix + '_pending_subject',
			label + 'Pending subject',
			proposal
				? proposal.personName || 'Person ' + (proposal.personNumber ?? proposal.personId)
				: hasMultiple
					? 'Multiple proposals'
					: '',
		)
	}
	return { definitions, values, proposals }
}

const variableText = (id: string) => '$(autodirector-mirusuite:' + id + ')'

export function productionPresets(self: MiruSuiteModuleInstance): CategorizedPresets {
	const presets: CategorizedPresets = {}
	const production = self.store.productionSnapshots
	if (!production) return presets
	if (production.ambient) {
		for (const { id, label } of ambientModes) {
			const preset = button(
				'AutoCut',
				label,
				[action('setAmbientMode', { mode: id })],
				[feedback('ambientMode', { mode: id })],
			)
			preset.style.text += '\n' + variableText('ambient_status')
			presets['ambientMode-' + id] = preset
		}
	}
	if (self.store.getSwitcherState().connectionStatus === 'CONNECTED') {
		for (const [mode, label] of [
			['start', 'Start EDL'],
			['stop', 'Stop EDL'],
		]) {
			presets['edl-' + mode] = button(
				'Switcher',
				label,
				[action('setEdlRecording', { mode })],
				[feedback('edlRecording', {}, { bgcolor: combineRgb(180, 0, 0) })],
			)
		}
	}
	for (const { id, name, components } of self.store.getDevices()) {
		if (id === undefined) continue
		const label = name ?? 'Device ' + id
		if (components?.presentationAutoCut && production.presentation.has(id)) {
			const preset = button(
				'AutoCut',
				label + '\nVideo Override',
				[action('setPresentationOverride', { deviceId: id, mode: 'toggle' })],
				[
					feedback('presentationOverride', { deviceId: id, mode: 'forced' }),
					feedback('presentationOverride', { deviceId: id, mode: 'suspended' }, { bgcolor: combineRgb(145, 85, 0) }),
				],
			)
			preset.style.text += '\n' + variableText('device_' + id + '_presentation_override')
			presets['presentationOverride-' + id] = preset
		}
		for (const [mode, configured, title] of [
			['speaking', components?.audioAutoCut, 'Speaking'],
			['playing', components?.playoutAutoCut, 'Playing'],
		] as const) {
			if (configured)
				presets['audioActivity-' + mode + '-' + id] = button(
					'Audio Activity',
					label + '\n' + title,
					[],
					[feedback('audioActivity', { deviceId: id, mode })],
				)
		}
	}
	for (const { distributorId, cameraId, name } of distributorCameras(self)) {
		const options = { distributorId, deviceId: cameraId }
		const prefix = distributorPrefix(distributorId, cameraId)
		for (const [mode, label] of [
			['confirm', 'Confirm'],
			['dismiss', 'Dismiss'],
		]) {
			const preset = button(
				'Person Distributor',
				label + '\n' + name,
				[action('decideRedistribution', { ...options, mode })],
				[feedback('redistributionPending', options, pendingStyle)],
			)
			preset.style.text += '\n' + variableText(prefix + '_pending_subject')
			presets[prefix + '-' + mode] = preset
		}
		presets[prefix + '-release'] = button(
			'Person Distributor',
			'Release\n' + name,
			[action('releaseAssignment', options)],
			[feedback('manualAssignment', options)],
		)
	}
	return presets
}
