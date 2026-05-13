import os
import pickle
import numpy as np
import logging
from typing import Dict, Any, Optional

logger = logging.getLogger(__name__)

# ── CONFIGURATION ─────────────────────────────────────────────────────────────
MODEL_PATH = os.path.join(os.path.dirname(__file__), "model.pkl")
XGB_LABELS = ["Sain (Normal)", "Fatigue Légère", "Sécheresse Modérée", "Sécheresse Sévère"]

# Variable globale pour le cache (Singleton Pattern)
_CACHED_MODEL = None

def load_model():
    """Charge le modèle en mémoire une seule fois pour optimiser les performances."""
    global _CACHED_MODEL
    if _CACHED_MODEL is None:
        if os.path.exists(MODEL_PATH):
            try:
                with open(MODEL_PATH, "rb") as f:
                    _CACHED_MODEL = pickle.load(f)
                logger.info("Modèle XGBoost chargé avec succès depuis le disque.")
            except Exception as e:
                logger.error(f"Erreur lors du chargement du fichier .pkl : {e}")
        else:
            logger.warning("Fichier model.pkl introuvable. Le système tourne en mode simulation.")
    return _CACHED_MODEL

def predict(features_dict: Dict[str, Any]) -> Dict[str, Any]:
    """
    Analyse les données et retourne un diagnostic complet.
    Incorpore une validation des données et un mode de secours.
    """
    model = load_model()
    
    # 1. Préparation et nettoyage des données d'entrée
    try:
        # On s'assure que chaque valeur est un float et on gère les None
        temp      = float(features_dict.get('temp', 25.0) or 25.0)
        humidity  = float(features_dict.get('humidity', 50.0) or 50.0)
        lux       = float(features_dict.get('lux', 300.0) or 300.0)
        eye_temp  = float(features_dict.get('eye_temp', 34.0) or 34.0)
        blink_rate = float(features_dict.get('blink_rate', 12.0) or 12.0)

        # 2. Si le modèle réel est présent
        if model is not None:
            # L'ordre doit correspondre exactement à l'entraînement du modèle
            input_vector = np.array([[temp, humidity, lux, eye_temp, blink_rate]], dtype=np.float32)
            
            # Prédiction de la classe
            pred_idx = int(model.predict(input_vector)[0])
            
            # Calcul de la confiance (probabilité)
            confidence = 0.0
            if hasattr(model, "predict_proba"):
                probas = model.predict_proba(input_vector)[0]
                confidence = float(np.max(probas))

            return {
                "prediction": XGB_LABELS[pred_idx] if pred_idx < len(XGB_LABELS) else "Inconnu",
                "confidence": round(confidence, 4),
                "status": "success",
                "recommendation": _get_recommendation(pred_idx)
            }

        # 3. Mode Simulation (Heuristique) si le modèle est absent
        return _logic_fallback(blink_rate, eye_temp)

    except Exception as e:
        logger.error(f"Erreur de prédiction : {e}")
        return {
            "prediction": "Erreur système",
            "confidence": 0.0,
            "status": "error",
            "message": str(e)
        }

def _logic_fallback(blink_rate: float, eye_temp: float) -> Dict[str, Any]:
    """Logique métier de secours basée sur des seuils cliniques."""
    if blink_rate < 7:
        res = {"label": XGB_LABELS[3], "conf": 0.80} # Sévère
    elif blink_rate < 12:
        res = {"label": XGB_LABELS[2], "conf": 0.70} # Modéré
    else:
        res = {"label": XGB_LABELS[0], "conf": 0.90} # Sain
    
    return {
        "prediction": res["label"],
        "confidence": res["conf"],
        "status": "simulated",
        "recommendation": "Veuillez charger un modèle réel pour plus de précision."
    }

def _get_recommendation(class_idx: int) -> str:
    """Retourne un conseil médical simplifié selon la classe."""
    recommendations = [
        "Tout va bien. Continuez vos pauses régulières.",
        "Pensez à cligner des yeux plus souvent devant l'écran.",
        "Utilisez des larmes artificielles et reposez vos yeux 5 minutes.",
        "Alerte : Sécheresse importante. Consultez un spécialiste."
    ]
    return recommendations[class_idx] if class_idx < len(recommendations) else ""