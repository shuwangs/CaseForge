import type { NextFunction, Request, Response } from "express";

import AppError from "../errors/AppError.js";
import {
	getCitationCountsByYear,
	getCitationMapData,
	getCitationsCountByProjectId,
} from "../services/citation.service.js";
import {
	createCitationBatch,
	getCitationBatchStatus,
} from "../services/citation-batch.service.js";
import { getJournalPublicationData } from "../services/publication.service.js";
import { idValidate } from "../utitls/idValidate.js";

export const enqueueCitationJobs = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const clerkId = req.clerkId;

		const { projectId } = req.params;
		if (!idValidate(projectId)) {
			throw new AppError("Invalid project Id", 400);
		}

		const idempotencyKey = req.get("Idempotency-Key");
		if (!idempotencyKey || idempotencyKey.length > 200) {
			throw new AppError("A valid Idempotency-Key header is required", 400);
		}
		const batchId = await createCitationBatch({
			clerkId,
			projectId: Number(projectId),
			idempotencyKey,
		});
		res.status(202).json({ success: true, batchId });
	} catch (err) {
		next(err);
	}
};

export const getCitationsMap = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const { projectId } = req.params;
		const clerkId = req.clerkId;

		const mapData = await getCitationMapData(projectId, clerkId);

		res.status(200).json({
			success: true,
			data: mapData,
		});
	} catch (err) {
		next(err);
	}
};

export const getCitationsYearlyCounts = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const { projectId } = req.params;
		const clerkId = req.clerkId;

		const yearlyCounts = await getCitationCountsByYear(projectId, clerkId);

		res.status(200).json({
			success: true,
			data: yearlyCounts,
		});
	} catch (err) {
		next(err);
	}
};

export const getProjectCitations = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const { projectId } = req.params;
		const clerkId = req.clerkId;

		const citations = await getCitationsCountByProjectId(projectId, clerkId);

		res.status(200).json({
			success: true,
			data: citations,
		});
	} catch (err) {
		next(err);
	}
};

export const getCitationStatus = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const { projectId } = req.params;
		const clerkId = req.clerkId;

		if (!idValidate(projectId)) {
			throw new AppError("Invalid project Id", 400);
		}

		const batchId = req.query.batchId;
		if (
			batchId !== undefined &&
			(typeof batchId !== "string" || !idValidate(batchId))
		) {
			throw new AppError("Invalid batch Id", 400);
		}
		const citationStatus = await getCitationBatchStatus(
			Number(projectId),
			clerkId,
			batchId === undefined ? undefined : Number(batchId),
		);
		res.status(200).json({
			success: true,
			projectId,
			clerkId,
			data: citationStatus,
		});
	} catch (err) {
		next(err);
	}
};

export const getProjectJournalPublications = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const { projectId } = req.params;
		const clerkId = req.clerkId;

		const journals = await getJournalPublicationData(projectId, clerkId);

		res.status(200).json({
			success: true,
			data: journals,
		});
	} catch (error) {
		next(error);
	}
};
