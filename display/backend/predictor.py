from __future__ import annotations

import warnings
from collections import Counter
from pathlib import Path
from typing import Any

import joblib
import numpy as np
from scipy.signal import butter, filtfilt, find_peaks

try:
    from sklearn.exceptions import InconsistentVersionWarning
except Exception:  # pragma: no cover - older sklearn fallback
    InconsistentVersionWarning = Warning

warnings.filterwarnings(
    "ignore",
    message="X does not have valid feature names, but RandomForestClassifier was fitted with feature names",
)
warnings.filterwarnings("ignore", category=InconsistentVersionWarning)


class UnifiedPredictor:
    def __init__(self, model_dir: str | Path) -> None:
        model_dir = Path(model_dir)

        self.veb_model = joblib.load(model_dir / "veb_model.pkl")
        self.veb_scaler = joblib.load(model_dir / "veb_feature_scaler.pkl")
        self.stress_model = joblib.load(model_dir / "wesad_model.pkl")
        self.stress_scaler = joblib.load(model_dir / "wesad_feature_scaler.pkl")

        self.veb_classes = {
            0: "Normal",
            1: "SVEB",
            2: "VEB",
            3: "Fusion",
            4: "Unknown",
        }
        self.stress_classes = {
            0: "Not Stressed",
            1: "Stressed",
        }

        self.veb_feature_order = [
            "pre_rr",
            "post_rr",
            "local_rr",
            "global_rr",
            "pre_rr_norm",
            "post_rr_norm",
            "local_rr_norm",
            "rr_diff",
            "rr_diff_abs",
            "mean_rr",
            "std_rr",
            "median_rr",
            "min_rr",
            "max_rr",
            "range_rr",
            "mean_hr",
            "std_hr",
            "min_hr",
            "max_hr",
            "sdnn",
            "rmssd",
            "sdsd",
            "nn50",
            "pnn50",
            "nn20",
            "pnn20",
            "cv_rr",
            "rr_rolling_mean",
            "rr_rolling_std",
        ]
        default_stress_order = [
            "mean_pp",
            "std_pp",
            "median_pp",
            "min_pp",
            "max_pp",
            "range_pp",
            "mean_hr",
            "std_hr",
            "min_hr",
            "max_hr",
            "sdnn",
            "rmssd",
            "sdsd",
            "nn50",
            "pnn50",
            "nn20",
            "pnn20",
            "cv_pp",
            "pp_rolling_mean",
            "pp_rolling_std",
            "pre_pp",
            "post_pp",
            "local_pp",
            "global_pp",
            "pre_pp_ratio",
            "post_pp_ratio",
            "local_pp_ratio",
            "pp_diff",
            "pp_diff_abs",
        ]
        self.stress_feature_order = list(getattr(self.stress_model, "feature_names_in_", default_stress_order))

        self.sample_rate = 100.0
        self.total_predictions = 0
        self.veb_count = 0
        self.normal_count = 0
        self.stress_count = 0
        self.not_stress_count = 0
        self.veb_history: list[dict[str, Any]] = []
        self.stress_history: list[dict[str, Any]] = []

    def bandpass_filter(self, signal: np.ndarray, lowcut: float = 0.5, highcut: float = 8.0) -> np.ndarray:
        nyquist = self.sample_rate / 2.0
        if nyquist <= 0:
            return signal

        safe_highcut = min(highcut, nyquist * 0.9)
        safe_lowcut = max(0.05, min(lowcut, safe_highcut * 0.5))

        if safe_highcut <= safe_lowcut:
            return signal

        low = safe_lowcut / nyquist
        high = safe_highcut / nyquist
        b, a = butter(4, [low, high], btype="band")
        filtered = filtfilt(b, a, signal)
        return filtered

    def detect_peaks(self, ppg_signal: np.ndarray) -> np.ndarray:
        filtered = self.bandpass_filter(ppg_signal)
        min_distance = int(self.sample_rate * 0.4)
        prominence = 0.3 * np.std(filtered)

        peaks, _ = find_peaks(
            filtered,
            distance=min_distance,
            prominence=prominence,
            height=np.mean(filtered),
        )
        return peaks

    def calculate_pp_intervals(self, peaks: np.ndarray) -> np.ndarray | None:
        if len(peaks) < 2:
            return None

        pp_intervals = np.diff(peaks) / self.sample_rate * 1000.0
        valid_mask = (pp_intervals >= 300) & (pp_intervals <= 1500)
        pp_intervals = pp_intervals[valid_mask]
        return pp_intervals

    def extract_hrv_features(self, pp_intervals: np.ndarray | None) -> dict[str, float] | None:
        if pp_intervals is None or len(pp_intervals) < 2:
            return None

        features: dict[str, float] = {}
        features["mean_rr"] = float(np.mean(pp_intervals))
        features["std_rr"] = float(np.std(pp_intervals))
        features["median_rr"] = float(np.median(pp_intervals))
        features["min_rr"] = float(np.min(pp_intervals))
        features["max_rr"] = float(np.max(pp_intervals))
        features["range_rr"] = float(features["max_rr"] - features["min_rr"])

        hr_values = 60000.0 / pp_intervals
        features["mean_hr"] = float(np.mean(hr_values))
        features["std_hr"] = float(np.std(hr_values))
        features["min_hr"] = float(np.min(hr_values))
        features["max_hr"] = float(np.max(hr_values))
        features["sdnn"] = float(np.std(pp_intervals))

        diff_pp = np.diff(pp_intervals)
        features["rmssd"] = float(np.sqrt(np.mean(diff_pp**2))) if len(diff_pp) else 0.0
        features["sdsd"] = float(np.std(diff_pp)) if len(diff_pp) else 0.0

        nn50 = np.sum(np.abs(diff_pp) > 50)
        features["nn50"] = float(nn50)
        features["pnn50"] = 100.0 * nn50 / len(pp_intervals) if len(pp_intervals) > 0 else 0.0

        nn20 = np.sum(np.abs(diff_pp) > 20)
        features["nn20"] = float(nn20)
        features["pnn20"] = 100.0 * nn20 / len(pp_intervals) if len(pp_intervals) > 0 else 0.0

        features["cv_rr"] = features["std_rr"] / features["mean_rr"] if features["mean_rr"] > 0 else 0.0

        window_size = min(10, len(pp_intervals))
        if window_size >= 2:
            rolling_means = [
                np.mean(pp_intervals[index : index + window_size])
                for index in range(len(pp_intervals) - window_size + 1)
            ]
            rolling_stds = [
                np.std(pp_intervals[index : index + window_size])
                for index in range(len(pp_intervals) - window_size + 1)
            ]
            features["rr_rolling_mean"] = float(np.mean(rolling_means))
            features["rr_rolling_std"] = float(np.mean(rolling_stds))
        else:
            features["rr_rolling_mean"] = features["mean_rr"]
            features["rr_rolling_std"] = features["std_rr"]

        return features

    def create_feature_map(self, pp_intervals: np.ndarray, current_idx: int) -> dict[str, float] | None:
        if current_idx < 1 or current_idx >= len(pp_intervals):
            return None

        pre_rr = pp_intervals[current_idx - 1]
        post_rr = pp_intervals[current_idx]

        local_start = max(0, current_idx - 5)
        local_end = min(len(pp_intervals), current_idx + 5)
        local_rr = np.mean(pp_intervals[local_start:local_end])
        global_rr = np.mean(pp_intervals)

        window_start = max(0, current_idx - 10)
        window_end = min(len(pp_intervals), current_idx + 10)
        window_pp = pp_intervals[window_start:window_end]

        hrv_features = self.extract_hrv_features(window_pp)
        if hrv_features is None:
            return None

        pre_rr_norm = float(pre_rr / global_rr)
        post_rr_norm = float(post_rr / global_rr)
        local_rr_norm = float(local_rr / global_rr)
        rr_diff = float(post_rr - pre_rr)
        rr_diff_abs = float(abs(rr_diff))

        return {
            "pre_rr": float(pre_rr),
            "post_rr": float(post_rr),
            "local_rr": float(local_rr),
            "global_rr": float(global_rr),
            "pre_rr_norm": pre_rr_norm,
            "post_rr_norm": post_rr_norm,
            "local_rr_norm": local_rr_norm,
            "rr_diff": rr_diff,
            "rr_diff_abs": rr_diff_abs,
            "mean_rr": hrv_features["mean_rr"],
            "std_rr": hrv_features["std_rr"],
            "median_rr": hrv_features["median_rr"],
            "min_rr": hrv_features["min_rr"],
            "max_rr": hrv_features["max_rr"],
            "range_rr": hrv_features["range_rr"],
            "mean_hr": hrv_features["mean_hr"],
            "std_hr": hrv_features["std_hr"],
            "min_hr": hrv_features["min_hr"],
            "max_hr": hrv_features["max_hr"],
            "sdnn": hrv_features["sdnn"],
            "rmssd": hrv_features["rmssd"],
            "sdsd": hrv_features["sdsd"],
            "nn50": hrv_features["nn50"],
            "pnn50": hrv_features["pnn50"],
            "nn20": hrv_features["nn20"],
            "pnn20": hrv_features["pnn20"],
            "cv_rr": hrv_features["cv_rr"],
            "rr_rolling_mean": hrv_features["rr_rolling_mean"],
            "rr_rolling_std": hrv_features["rr_rolling_std"],
            "pre_pp": float(pre_rr),
            "post_pp": float(post_rr),
            "local_pp": float(local_rr),
            "global_pp": float(global_rr),
            "pre_pp_ratio": pre_rr_norm,
            "post_pp_ratio": post_rr_norm,
            "local_pp_ratio": local_rr_norm,
            "pp_diff": rr_diff,
            "pp_diff_abs": rr_diff_abs,
            "mean_pp": hrv_features["mean_rr"],
            "std_pp": hrv_features["std_rr"],
            "median_pp": hrv_features["median_rr"],
            "min_pp": hrv_features["min_rr"],
            "max_pp": hrv_features["max_rr"],
            "range_pp": hrv_features["range_rr"],
            "cv_pp": hrv_features["cv_rr"],
            "pp_rolling_mean": hrv_features["rr_rolling_mean"],
            "pp_rolling_std": hrv_features["rr_rolling_std"],
        }

    def create_ordered_vector(self, feature_map: dict[str, float], feature_order: list[str]) -> np.ndarray:
        return np.asarray([feature_map[name] for name in feature_order], dtype=np.float64)

    def predict(self, signal: list[float], sample_rate: float) -> dict[str, Any]:
        self.sample_rate = float(sample_rate)
        ppg_signal = np.asarray(signal, dtype=np.float64)

        peaks = self.detect_peaks(ppg_signal)
        if len(peaks) < 10:
            return {
                "success": False,
                "error": "Insufficient peaks detected (need at least 10 beats)",
            }

        pp_intervals = self.calculate_pp_intervals(peaks)
        if pp_intervals is None or len(pp_intervals) < 2:
            return {
                "success": False,
                "error": "Insufficient PP intervals",
            }

        veb_predictions: list[int] = []
        veb_confidences: list[float] = []

        for index in range(1, len(pp_intervals) - 1):
            feature_map = self.create_feature_map(pp_intervals, index)
            if feature_map is None:
                continue

            features = self.create_ordered_vector(feature_map, self.veb_feature_order)
            features_scaled = self.veb_scaler.transform(features.reshape(1, -1))
            veb_prediction = int(self.veb_model.predict(features_scaled)[0])
            veb_confidence = float(self.veb_model.predict_proba(features_scaled)[0][veb_prediction])

            veb_predictions.append(veb_prediction)
            veb_confidences.append(veb_confidence)

        if not veb_predictions:
            return {
                "success": False,
                "error": "No valid VEB predictions",
            }

        stress_feature_map = self.create_feature_map(pp_intervals, len(pp_intervals) // 2)
        if stress_feature_map is None:
            return {
                "success": False,
                "error": "Cannot extract stress features",
            }

        stress_features = self.create_ordered_vector(stress_feature_map, self.stress_feature_order)
        stress_features_scaled = self.stress_scaler.transform(stress_features.reshape(1, -1))
        stress_prediction = int(self.stress_model.predict(stress_features_scaled)[0])
        stress_confidence = float(
            self.stress_model.predict_proba(stress_features_scaled)[0][stress_prediction]
        )

        avg_pp = np.mean(pp_intervals)
        heart_rate = 60000.0 / avg_pp
        dominant_veb = Counter(veb_predictions).most_common(1)[0][0]

        self.total_predictions += len(veb_predictions)
        self.veb_count = veb_predictions.count(2)
        self.normal_count = veb_predictions.count(0)

        if stress_prediction == 1:
            self.stress_count += 1
        else:
            self.not_stress_count += 1

        self.veb_history.extend(
            {
                "class": int(prediction),
                "confidence": float(confidence),
                "class_name": self.veb_classes[prediction],
            }
            for prediction, confidence in zip(veb_predictions[-5:], veb_confidences[-5:])
        )
        self.stress_history.append(
            {
                "class": int(stress_prediction),
                "confidence": float(stress_confidence),
                "class_name": self.stress_classes[stress_prediction],
            }
        )

        if len(self.veb_history) > 20:
            self.veb_history = self.veb_history[-20:]
        if len(self.stress_history) > 20:
            self.stress_history = self.stress_history[-20:]

        return {
            "success": True,
            "heartRate": round(float(heart_rate), 1),
            "peakCount": int(len(peaks)),
            "intervalCount": int(len(pp_intervals)),
            "rhythm": {
                "status": self.veb_classes[dominant_veb],
                "classId": int(dominant_veb),
                "confidence": round(float(np.mean(veb_confidences)), 4),
                "vebCount": int(veb_predictions.count(2)),
                "normalCount": int(veb_predictions.count(0)),
                "recentClasses": [int(prediction) for prediction in veb_predictions[-8:]],
            },
            "stress": {
                "status": self.stress_classes[stress_prediction],
                "classId": int(stress_prediction),
                "confidence": round(float(stress_confidence), 4),
            },
            "features": {
                "meanPP": round(float(np.mean(pp_intervals)), 2),
                "sdnn": round(float(np.std(pp_intervals)), 2),
                "rmssd": round(
                    float(np.sqrt(np.mean(np.diff(pp_intervals) ** 2))) if len(pp_intervals) > 1 else 0.0,
                    2,
                ),
            },
        }
