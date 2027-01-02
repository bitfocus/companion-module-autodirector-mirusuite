# Release notes

## 1.2.0 - 2027-01-02

- Versioning correction: the live production controls first shipped in 1.1.2 (AutoCut ambient mode and presentation override, Audio Activity, Preset Unreachable, EDL, Person Distributor). They are new features and are versioned as a minor release, 1.2.0.
- Person Distributor presets and help now use the action's own terms: Confirm and Dismiss (previously labelled Accept and Decline).
- Fix live state such as the AutoCut countdown being blanked on every project update; only a real project change or a lost stream clears it now.

## 1.1.2 - 2026-12-21

- Add live production controls: AutoCut ambient mode and presentation video override, Audio Activity speaking and playing status, Preset Unreachable feedback, Start and Stop EDL, and Person Distributor Accept, Decline and Release.
- EDL recording works on any connected switcher, not only ATEM. Each press reads the current recorder state and logs what it did.
- Person Distributor presets: Accept and Decline for each distributed camera, with yellow pending feedback.
- Production commands rejected by MiruSuite no longer mark the connection as disconnected, and live state is restored after HTTP recovery.

- Fix packaged installs failing to load presets and variables; embed small PTZ graphics.
- Migrate passwords for existing 1.0.3 connections in a new upgrade step.
- Use typed API 2.1 actions, feedbacks and native presets.
- Fix conditional option visibility, bound HTTP requests to five seconds, and avoid redundant variable updates.
- Align the runtime, Yarn configuration, repository files and CI with the API 2.1 template (Node 26).

### Migration notice for 1.1.0

The 1.1.0 release removed automatic button learning without a migration notice.
Removed actions: `learnAutoButtons`, `playAutoPreset`, `overwriteAutoPreset`,
`clearAllAutoButtons`. Removed feedbacks: `learnMode`, `autoPreset`. Removed variables:
`learningMode`, `offlineMode`, `autoConfiguredButtons`.

Existing buttons must be updated manually: use Play Preset, Overwrite Preset and
Active Preset with explicit saved MiruSuite presets. Automatic button assignment
and offline learning have no direct replacement. See companion/HELP.md for upgrade
instructions. Future feature removals require a major release.
