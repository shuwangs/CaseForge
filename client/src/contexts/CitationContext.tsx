import { useAuth } from "@clerk/react-router";
import { createContext, useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import {
	fetchCitationMapData,
	fetchCitationStatus,
	fetchCitationYearlyCounts,
	fetchJournalPublicationData,
	getCitations,
} from "../apis/citationApi.ts";

export const CitationContext = createContext();

export const CitationProvider = ({ children }) => {
	const navigate = useNavigate();
	const { getToken, _isSignedIn, _isLoaded } = useAuth();
	const submissionKeys = useRef(new Map());
	const inFlight = useRef(new Set());
	const polls = useRef(new Map());
	useEffect(
		() => () => {
			for (const timer of polls.current.values()) clearInterval(timer);
		},
		[],
	);
	const [citationStatus, setCitationStatus] = useState(null);
	const [isPolling, setIsPolling] = useState(false);
	const [citationYearlyCount, setCitationYearlyCount] = useState(null);
	const [citationMap, setCitationMap] = useState(null);
	const [journalPublicationData, setJournalPublicationData] = useState(null);

	const [loading, setLoading] = useState(false);
	const [error, setError] = useState("");

	const handleFetchCitations = async (projectId, collectAgain = false) => {
		if (inFlight.current.has(projectId)) return;
		inFlight.current.add(projectId);
		const storageKey = `caseforge-citation-submission:${projectId}`;
		try {
			let submission = submissionKeys.current.get(projectId);
			if (!submission) {
				const saved = sessionStorage.getItem(storageKey);
				if (saved) submission = JSON.parse(saved);
			}
			// A failed Collect Again response is still the same submission on retry.
			if (!submission || (collectAgain && submission.accepted)) {
				submission = { key: crypto.randomUUID(), accepted: false };
			}
			submissionKeys.current.set(projectId, submission);
			sessionStorage.setItem(storageKey, JSON.stringify(submission));
			setLoading(true);
			setError("");
			const token = await getToken();
			const result = await getCitations(projectId, token, submission.key);
			submission.accepted = true;
			sessionStorage.setItem(storageKey, JSON.stringify(submission));
			startPollingCitationStatus(projectId, result.batchId);

			// navigate to dashboard
			navigate(`/projects/${projectId}/dashboard`);
		} catch (err) {
			setError(err.message);
			throw new Error("Fetch citations failed.");
		} finally {
			inFlight.current.delete(projectId);
			setLoading(false);
		}
	};

	const startPollingCitationStatus = (projectId, batchId) => {
		clearInterval(polls.current.get(projectId));
		setIsPolling(true);
		const citationIntervalId = setInterval(async () => {
			try {
				const token = await getToken();
				const result = await fetchCitationStatus(projectId, token, batchId);

				setCitationStatus(result.data);
				const { active, _completed, wait, failed } = result.data;

				const stillProcessing = active > 0 || wait > 0;
				const hasFailed = failed > 0;

				if (!stillProcessing) {
					clearInterval(citationIntervalId);
					setIsPolling(false);

					if (hasFailed) {
						setError("Some citation jobs failed. Please try again.");
						return;
					}

					// jobs finished, refresh dashboard data

					await loadCitationResults(projectId);
				}
			} catch (err) {
				console.error(err.message);
				clearInterval(citationIntervalId);
				setIsPolling(false);
				setError(err.message);
			}
		}, 2000);
		polls.current.set(projectId, citationIntervalId);
	};

	const loadCitationResults = useCallback(
		async (projectId) => {
			setLoading(true);
			setError("");

			try {
				const token = await getToken();

				const [journalPublicationData, yearlyData, mapData] = await Promise.all(
					[
						fetchJournalPublicationData(projectId, token),
						fetchCitationYearlyCounts(projectId, token),
						fetchCitationMapData(projectId, token),
					],
				);

				setJournalPublicationData(journalPublicationData);
				setCitationYearlyCount(yearlyData);
				setCitationMap(mapData);
			} catch (err) {
				setError(err.message);
				throw err;
			} finally {
				setLoading(false);
			}
		},
		[getToken],
	);

	const values = {
		citationMap,
		citationYearlyCount,
		citationStatus,
		journalPublicationData,
		error,
		isPolling,
		loading,
		setCitationStatus,
		handleFetchCitations,
		loadCitationResults,
		startPollingCitationStatus,
	};
	return (
		<CitationContext.Provider value={values}>
			{children}
		</CitationContext.Provider>
	);
};
