import { describe, expect, it } from "vitest";
import {
	type AudioSourceDescriptor,
	addAudioTrack,
	audibleAudioTracks,
	canRedoAudioSession,
	canUndoAudioSession,
	checkpointAudioSession,
	clipEndUs,
	clipHeadHandleUs,
	clipTailHandleUs,
	commitAudioSession,
	computeCrossfadeExtent,
	createAudioSessionHistory,
	createEmptyAudioSession,
	dbToLinear,
	deleteAudioClips,
	evaluateFadeGain,
	evaluateRenderSegmentGainAt,
	findAudioSeams,
	formatTrackLevelDb,
	formatTrackPan,
	importAudioSources,
	insertCutSelection,
	makeRoomForCrossfade,
	moveAudioClip,
	previewAudioSession,
	redoAudioSession,
	removeAudioTrack,
	removeCrossfade,
	renameAudioTrack,
	reorderAudioTrack,
	resolveAudioRenderPlan,
	rippleDeleteRange,
	sessionDurationUs,
	setCrossfade,
	slipAudioClip,
	splitAudioClipsAt,
	trackLevelDbToLinear,
	trimAudioClip,
	undoAudioSession,
	updateAudioClip,
	updateAudioTrack,
	updateCrossfade,
} from "./index";

function makeIdFactory() {
	let seq = 0;
	return (prefix: string) => `${prefix}-${++seq}`;
}

function makeSource(
	sourceId: string,
	durationUs: number,
	streamCount = 1,
): AudioSourceDescriptor {
	return {
		durationUs,
		fileName: `${sourceId}.wav`,
		label: sourceId,
		sourceId,
		streams: Array.from({ length: streamCount }, (_, idx) => ({
			channels: 2,
			codec: "pcm-s16",
			durationUs,
			label: streamCount > 1 ? `Track ${idx + 1}` : undefined,
			sampleRate: 48_000,
			streamId: `${sourceId}-stream-${idx + 1}`,
		})),
	};
}

describe("audio-session tracks, import, and Cut handoff", () => {
	it("imports single-stream files sequentially on A1 and expands multi-stream files onto sibling tracks", () => {
		const idFactory = makeIdFactory();
		const s1 = makeSource("intro", 3_000_000, 1);
		const s2 = makeSource("dialogue", 5_000_000, 2);
		const s3 = makeSource("outro", 2_000_000, 1);

		const { addedClipIds, session } = importAudioSources(
			createEmptyAudioSession(),
			[s1, s2, s3],
			{ idFactory },
		);

		expect(session.tracks.map((t) => t.name)).toEqual(["A1", "A2"]);
		expect(addedClipIds).toHaveLength(4);
		expect(session.clips).toMatchObject([
			{
				durationUs: 3_000_000,
				sourceId: "intro",
				startUs: 0,
				trackId: session.tracks[0].id,
			},
			{
				durationUs: 5_000_000,
				sourceId: "dialogue",
				startUs: 3_000_000,
				streamId: "dialogue-stream-1",
				trackId: session.tracks[0].id,
			},
			{
				durationUs: 5_000_000,
				sourceId: "dialogue",
				startUs: 3_000_000,
				streamId: "dialogue-stream-2",
				trackId: session.tracks[1].id,
			},
			{
				durationUs: 2_000_000,
				sourceId: "outro",
				startUs: 8_000_000,
				trackId: session.tracks[0].id,
			},
		]);
		expect(sessionDurationUs(session)).toBe(10_000_000);
	});

	it("inserts a Cut selection with real handles and respects Cut track include/volume decisions", () => {
		const idFactory = makeIdFactory();
		const source = makeSource("cut-video", 10_000_000, 2);

		const { addedClipIds, session } = insertCutSelection(
			createEmptyAudioSession(),
			{
				selection: { endUs: 7_000_000, startUs: 2_000_000 },
				source,
				trackDecisions: {
					"cut-video-stream-1": { include: true, volumePercent: 150 },
					"cut-video-stream-2": { include: false, volumePercent: 100 },
				},
			},
			{ idFactory },
		);

		expect(addedClipIds).toHaveLength(1);
		expect(session.tracks).toHaveLength(1);
		const clip = session.clips[0];
		expect(clip.sourceInUs).toBe(2_000_000);
		expect(clip.durationUs).toBe(5_000_000);
		expect(clipHeadHandleUs(clip)).toBe(2_000_000);
		expect(clipTailHandleUs(clip)).toBe(3_000_000);
		// 150% linear boost = 1.5x -> ~+3.5 dB
		expect(clip.gainDb).toBeCloseTo(3.5, 1);
	});

	it("adds, renames, reorders, updates, and removes tracks with levelDb/pan clamping and solo/mute rules", () => {
		const idFactory = makeIdFactory();
		let { session } = addAudioTrack(createEmptyAudioSession(), { idFactory });
		({ session } = addAudioTrack(session, { idFactory }));
		expect(session.tracks.map((t) => t.name)).toEqual(["A1", "A2"]);

		const [t1, t2] = session.tracks;
		session = renameAudioTrack(session, t1.id, "Dialogue");
		session = updateAudioTrack(session, t1.id, { levelDb: 25, pan: -1.8 });
		session = updateAudioTrack(session, t2.id, {
			levelDb: -60,
			pan: 0.5,
			solo: true,
		});

		expect(session.tracks[0]).toMatchObject({
			levelDb: 10,
			name: "Dialogue",
			pan: -1,
		});
		expect(formatTrackPan(-1)).toBe("L100");
		expect(formatTrackPan(0)).toBe("C");
		expect(formatTrackPan(0.5)).toBe("R50");
		expect(formatTrackLevelDb(-60)).toBe("-∞ dB");
		expect(trackLevelDbToLinear(-60)).toBe(0);
		expect(trackLevelDbToLinear(0)).toBe(1);

		const mix = audibleAudioTracks(session);
		expect(mix[0].audible).toBe(false);
		expect(mix[1].audible).toBe(true);
		expect(mix[1].gainLinear).toBe(0); // -60 dB = silence

		session = reorderAudioTrack(session, t2.id, 0);
		expect(session.tracks.map((t) => t.id)).toEqual([t2.id, t1.id]);

		// Locked track cannot be removed unless forced.
		session = updateAudioTrack(session, t1.id, { locked: true });
		expect(removeAudioTrack(session, t1.id).tracks).toHaveLength(2);
		expect(
			removeAudioTrack(session, t1.id, { force: true }).tracks,
		).toHaveLength(1);
	});
});

describe("audio-session clip edits, crossfades, and makeRoomForCrossfade", () => {
	it("splits, trims, moves with overlap resolution, slips, deletes, and ripple-deletes ranges", () => {
		const idFactory = makeIdFactory();
		const s1 = makeSource("clipA", 6_000_000);
		let { session } = importAudioSources(createEmptyAudioSession(), [s1], {
			idFactory,
		});
		const [clipA] = session.clips;

		// Split at 2s.
		const splitRes = splitAudioClipsAt(session, 2_000_000, { idFactory });
		session = splitRes.session;
		expect(session.clips).toHaveLength(2);
		expect(session.clips[0]).toMatchObject({
			durationUs: 2_000_000,
			sourceInUs: 0,
			startUs: 0,
		});
		expect(session.clips[1]).toMatchObject({
			durationUs: 4_000_000,
			sourceInUs: 2_000_000,
			startUs: 2_000_000,
		});

		// Trim head of second clip by +500ms, then slip by -250ms.
		const rightId = session.clips[1].id;
		session = trimAudioClip(session, rightId, "head", 500_000);
		expect(session.clips[1]).toMatchObject({
			durationUs: 3_500_000,
			sourceInUs: 2_500_000,
			startUs: 2_500_000,
		});
		session = slipAudioClip(session, rightId, -250_000);
		expect(session.clips[1]).toMatchObject({
			durationUs: 3_500_000,
			sourceInUs: 2_250_000,
			startUs: 2_500_000,
		});

		// Move right clip into left clip with clamp mode -> snaps flush at 2_000_000.
		session = moveAudioClip(session, rightId, {
			overlapMode: "clamp",
			startUs: 1_500_000,
		});
		expect(session.clips[1].startUs).toBe(2_000_000);

		// Move with reject mode into left clip -> no-op.
		expect(
			moveAudioClip(session, rightId, {
				overlapMode: "reject",
				startUs: 1_000_000,
			}),
		).toBe(session);

		// Ripple-delete [1s, 3s) -> removes 2s across the seam and shifts tail left by 2s.
		session = rippleDeleteRange(
			session,
			{ endUs: 3_000_000, startUs: 1_000_000 },
			{ idFactory },
		);
		expect(session.clips).toMatchObject([
			{ durationUs: 1_000_000, id: clipA.id, startUs: 0 },
			{ durationUs: 2_500_000, id: rightId, startUs: 1_000_000 },
		]);

		// Clip gain & fade updates.
		session = updateAudioClip(session, clipA.id, {
			fadeInUs: 200_000,
			gainDb: 18, // clamps to +12
		});
		expect(session.clips[0].gainDb).toBe(12);
		expect(session.clips[0].fadeInUs).toBe(200_000);

		session = deleteAudioClips(session, [clipA.id]);
		expect(session.clips).toHaveLength(1);
	});

	it("auto-runs makeRoomForCrossfade on a 0-handle seam for Equal power/Linear, shifting trailing clips while preserving seams", () => {
		const idFactory = makeIdFactory();
		const s1 = makeSource("a", 5_000_000);
		const s2 = makeSource("b", 5_000_000);
		const s3 = makeSource("c", 4_000_000);

		let { session } = importAudioSources(
			createEmptyAudioSession(),
			[s1, s2, s3],
			{ idFactory },
		);
		const [c1, c2, c3] = session.clips;
		expect(findAudioSeams(session)).toHaveLength(2);
		expect(clipTailHandleUs(c1)).toBe(0);
		expect(clipHeadHandleUs(c2)).toBe(0);

		// Adding Equal power crossfade (1s) on 0-handle seam auto-makes room!
		const added = setCrossfade(session, {
			curve: "equal-power",
			durationUs: 1_000_000,
			idFactory,
			leftClipId: c1.id,
			rightClipId: c2.id,
		});
		expect(added.madeRoom).toBe(true);
		expect(added.crossfade).not.toBeNull();
		session = added.session;

		const updatedC1 = session.clips.find((c) => c.id === c1.id)!;
		const updatedC2 = session.clips.find((c) => c.id === c2.id)!;
		const updatedC3 = session.clips.find((c) => c.id === c3.id)!;

		// c1 trimmed 0.5s tail, c2 trimmed 0.5s head and shifted left 0.5s, c3 shifted left 1.0s!
		expect(updatedC1.durationUs).toBe(4_500_000);
		expect(clipTailHandleUs(updatedC1)).toBe(500_000);
		expect(updatedC2.startUs).toBe(4_500_000);
		expect(updatedC2.sourceInUs).toBe(500_000);
		expect(updatedC2.durationUs).toBe(4_500_000);
		expect(clipHeadHandleUs(updatedC2)).toBe(500_000);
		// Downstream seam between c2 and c3 stays flush at 9.0s!
		expect(clipEndUs(updatedC2)).toBe(9_000_000);
		expect(updatedC3.startUs).toBe(9_000_000);

		const extent = computeCrossfadeExtent(session, added.crossfade!);
		expect(extent).toMatchObject({
			atUs: 4_500_000,
			effectiveDurationUs: 1_000_000,
			fromUs: 4_000_000,
			limitedByHandles: false,
			toUs: 5_000_000,
		});

		// Verify render plan has overlapping equal-power curves summing to constant power!
		const plan = resolveAudioRenderPlan(session);
		const seg1 = plan.find((s) => s.clipId === c1.id)!;
		const seg2 = plan.find((s) => s.clipId === c2.id)!;
		expect(seg1.startUs).toBe(0);
		expect(seg1.durationUs).toBe(5_000_000);
		expect(seg2.startUs).toBe(4_000_000);
		expect(seg2.sourceInUs).toBe(0);
		expect(seg2.durationUs).toBe(5_000_000);

		const g1Mid = evaluateRenderSegmentGainAt(seg1, 4_500_000);
		const g2Mid = evaluateRenderSegmentGainAt(seg2, 4_500_000);
		expect(g1Mid * g1Mid + g2Mid * g2Mid).toBeCloseTo(1, 5);

		// Switch to Linear curve: amplitudes sum to 1.0 at midpoint!
		session = updateCrossfade(session, added.crossfade!.id, {
			curve: "linear",
		});
		const linearPlan = resolveAudioRenderPlan(session);
		const l1 = evaluateRenderSegmentGainAt(
			linearPlan.find((s) => s.clipId === c1.id)!,
			4_500_000,
		);
		const l2 = evaluateRenderSegmentGainAt(
			linearPlan.find((s) => s.clipId === c2.id)!,
			4_500_000,
		);
		expect(l1 + l2).toBeCloseTo(1, 5);

		session = removeCrossfade(session, added.crossfade!.id);
		expect(session.crossfades).toHaveLength(0);
	});

	it("applies dip-to-silence with 0 handles and 0 shift", () => {
		const idFactory = makeIdFactory();
		const s1 = makeSource("a", 4_000_000);
		const s2 = makeSource("b", 4_000_000);
		let { session } = importAudioSources(createEmptyAudioSession(), [s1, s2], {
			idFactory,
		});
		const [c1, c2] = session.clips;

		const res = setCrossfade(session, {
			curve: "dip-to-silence",
			durationUs: 1_000_000,
			idFactory,
			leftClipId: c1.id,
			rightClipId: c2.id,
		});

		expect(res.madeRoom).toBe(false);
		expect(res.session.clips[0].durationUs).toBe(4_000_000);
		expect(res.session.clips[1].startUs).toBe(4_000_000);

		const extent = computeCrossfadeExtent(res.session, res.crossfade!);
		expect(extent).toMatchObject({
			atUs: 4_000_000,
			effectiveDurationUs: 1_000_000,
			fromUs: 3_500_000,
			limitedByHandles: false,
			postUs: 500_000,
			preUs: 500_000,
			toUs: 4_500_000,
		});

		const plan = resolveAudioRenderPlan(res.session);
		const seg1 = plan.find((s) => s.clipId === c1.id)!;
		const seg2 = plan.find((s) => s.clipId === c2.id)!;
		// No overlap: seg1 ends at 4.0s, seg2 starts at 4.0s; both hit 0 at the seam!
		expect(seg1.startUs + seg1.durationUs).toBe(4_000_000);
		expect(seg2.startUs).toBe(4_000_000);
		expect(evaluateRenderSegmentGainAt(seg1, 3_500_000)).toBeCloseTo(1, 5);
		expect(evaluateRenderSegmentGainAt(seg1, 3_999_999)).toBeLessThan(0.001);
		expect(evaluateRenderSegmentGainAt(seg2, 4_000_000)).toBeCloseTo(0, 5);
		expect(evaluateRenderSegmentGainAt(seg2, 4_500_000)).toBeCloseTo(1, 5);
		expect(evaluateFadeGain(0.5, "dip-to-silence")).toBeCloseTo(0.5, 5);
		expect(dbToLinear(6)).toBeCloseTo(1.99526, 4);
	});

	it("handles explicit makeRoomForCrossfade on short clips without shrinking past half-overlap", () => {
		const idFactory = makeIdFactory();
		const s1 = makeSource("short1", 600_000);
		const s2 = makeSource("short2", 600_000);
		let { session } = importAudioSources(createEmptyAudioSession(), [s1, s2], {
			idFactory,
		});
		const [c1, c2] = session.clips;
		const room = makeRoomForCrossfade(session, c1.id, c2.id, 1_000_000);
		session = room.session;

		// Each 600ms clip trims 300ms so both have 300ms clip + 300ms handle -> full 600ms crossfade!
		expect(room.trimmedLeftUs).toBe(300_000);
		expect(room.trimmedRightUs).toBe(300_000);
		const xfade = setCrossfade(session, {
			autoMakeRoom: false,
			curve: "equal-power",
			durationUs: 600_000,
			idFactory,
			leftClipId: c1.id,
			rightClipId: c2.id,
		});
		const extent = computeCrossfadeExtent(xfade.session, xfade.crossfade!);
		expect(extent?.effectiveDurationUs).toBe(600_000);
		expect(extent?.limitedByHandles).toBe(false);
	});
});

describe("audio-session snapshot history", () => {
	it("supports commit, preview/checkpoint, undo, and redo", () => {
		const idFactory = makeIdFactory();
		let history = createAudioSessionHistory();
		expect(canUndoAudioSession(history)).toBe(false);
		expect(canRedoAudioSession(history)).toBe(false);

		const step1 = addAudioTrack(history.present, { idFactory }).session;
		history = commitAudioSession(history, step1);
		expect(canUndoAudioSession(history)).toBe(true);
		expect(history.present.tracks).toHaveLength(1);

		// Checkpoint + multiple preview updates collapse to a single undo step.
		history = checkpointAudioSession(history);
		const trackId = history.present.tracks[0].id;
		history = previewAudioSession(
			history,
			updateAudioTrack(history.present, trackId, { levelDb: -3 }),
		);
		history = previewAudioSession(
			history,
			updateAudioTrack(history.present, trackId, { levelDb: -6 }),
		);
		expect(history.present.tracks[0].levelDb).toBe(-6);

		history = undoAudioSession(history);
		expect(history.present.tracks[0].levelDb).toBe(0);
		expect(canRedoAudioSession(history)).toBe(true);

		history = redoAudioSession(history);
		expect(history.present.tracks[0].levelDb).toBe(-6);

		history = undoAudioSession(undoAudioSession(history));
		expect(history.present.tracks).toHaveLength(0);
	});
});
