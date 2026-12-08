//! HoldingClassificationService: the member's own verdict on what a holding is (tier, sector,
//! country), keyed on (member, ticker) so it outlives resyncs and covers every account. A sector
//! or a country is one key, or the member's own weights when the holding is a fund.

use std::collections::HashMap;
use std::sync::LazyLock;

use axum::extract::State;
use regex::Regex;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};

use crate::AppState;
use crate::accounts::analysis::profiles::{self, ProfileSlice};
use crate::auth::Auth;
use crate::db::{self, AsDbHandle, DbExec, DbFromRow};
use crate::error::AppResult;
use crate::http::json::{Errors, Json, Path, Validate};
use crate::ledger::access;
use crate::ledger::decimal::{HALF_UP, set_scale};
use crate::ledger::model::WealthTier;
use crate::ledger::sync_values::java_trim;
use crate::routes::Routes;

pub fn register(routes: &mut Routes) {
    routes
        .get("/api/accounts/{id}/holdings/{ticker}/classification", view)
        .put(
            "/api/accounts/{id}/holdings/{ticker}/classification",
            classify,
        );
}

/// A holding_classification row.
#[derive(Debug, Clone, PartialEq, DbFromRow)]
pub struct HoldingClassification {
    pub id: i64,
    pub ticker: String,
    pub wealth_tier: Option<WealthTier>,
    pub sector_key: Option<String>,
    pub country_key: Option<String>,
}

const COLUMNS: &str = "id, ticker, wealth_tier, sector_key, country_key";

/// findByMemberId keyed by upper-cased ticker, as every reader looks it up.
pub async fn overrides_of<'e>(
    db: impl DbExec<'e>,
    member_id: i64,
) -> sqlx::Result<HashMap<String, HoldingClassification>> {
    let rows: Vec<HoldingClassification> = db::query_as(&format!(
        "SELECT {COLUMNS} FROM holding_classification WHERE member_id = $1 ORDER BY id"
    ))
    .bind(member_id)
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .map(|c| (c.ticker.to_uppercase(), c))
        .collect())
}

async fn find<'e>(
    db: impl DbExec<'e>,
    member_id: i64,
    ticker: &str,
) -> sqlx::Result<Option<HoldingClassification>> {
    db::query_as(&format!(
        "SELECT {COLUMNS} FROM holding_classification WHERE member_id = $1 AND ticker = $2"
    ))
    .bind(member_id)
    .bind(ticker)
    .fetch_optional(db)
    .await
}

/// The member's hand-entered weights, keyed by upper-cased ticker, in the order they were saved:
/// the slices of a look-through no provider publishes.
pub async fn weights_of<'e>(
    db: impl DbExec<'e>,
    member_id: i64,
) -> sqlx::Result<HashMap<String, Vec<ProfileSlice>>> {
    let rows: Vec<(String, String, String, Decimal)> = db::query_as(
        "SELECT c.ticker, s.kind, s.label, s.percent FROM holding_classification_slice s \
         JOIN holding_classification c ON c.id = s.classification_id \
         WHERE c.member_id = $1 ORDER BY s.id",
    )
    .bind(member_id)
    .fetch_all(db)
    .await?;
    let mut weights: HashMap<String, Vec<ProfileSlice>> = HashMap::new();
    for (ticker, kind, label, percent) in rows {
        weights
            .entry(ticker.to_uppercase())
            .or_default()
            .push(ProfileSlice {
                kind,
                label,
                percent,
            });
    }
    Ok(weights)
}

const SECTOR_KIND: &str = "SECTOR";
const COUNTRY_KIND: &str = "COUNTRY";
/// holding_classification_slice.percent is numeric(6, 3).
const PERCENT_SCALE: u32 = 3;
/// Eleven sectors, or the countries of a world fund's factsheet: thirty is already generous.
const MAX_WEIGHTS: usize = 30;
/// The bucket the roll-up gives to what the weights leave below 100 %: never a key to weigh.
const REMAINDER_KEY: &str = "other";

/// One weight of a hand-entered composition: a sector or country key and its share of the line.
#[derive(Debug, Serialize)]
pub struct Weight {
    key: String,
    #[serde(with = "crate::accounts::jdecimal")]
    percent: Decimal,
}

/// A weight as it is sent: both fields optional, so a missing one is a 422 naming it.
#[derive(Debug, Deserialize)]
pub struct WeightRequest {
    key: Option<String>,
    percent: Option<Decimal>,
}

/// The weights of one axis as the API answers them; none when the axis has no weights.
fn axis(slices: &[ProfileSlice], kind: &str) -> Option<Vec<Weight>> {
    let weights: Vec<Weight> = slices
        .iter()
        .filter(|slice| slice.kind == kind)
        .map(|slice| Weight {
            key: slice.label.clone(),
            percent: slice.percent,
        })
        .collect();
    (!weights.is_empty()).then_some(weights)
}

/// HoldingClassificationView: the override in force and, apart, what the providers inferred.
#[serde_with::skip_serializing_none]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HoldingClassificationView {
    ticker: String,
    wealth_tier: Option<WealthTier>,
    sector_key: Option<String>,
    country_key: Option<String>,
    sector_weights: Option<Vec<Weight>>,
    country_weights: Option<Vec<Weight>>,
    inferred_sector_key: Option<String>,
    inferred_country_key: Option<String>,
    profile_looked: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HoldingClassificationRequest {
    wealth_tier: Option<WealthTier>,
    sector_key: Option<String>,
    country_key: Option<String>,
    sector_weights: Option<Vec<WeightRequest>>,
    country_weights: Option<Vec<WeightRequest>>,
}

static COUNTRY: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[A-Z]{2}$").expect("regex"));
/// A weighed sector is a taxonomy key as the look-through spells them. Free text would let
/// "Other" pass for a sector and "Technology" sit beside "technology".
static SECTOR_KEY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new("^[a-z0-9_]{1,40}$").expect("regex"));

impl Validate for HoldingClassificationRequest {
    fn validate(&self, errors: &mut Errors) {
        errors
            .size("sectorKey", self.sector_key.as_deref(), 0, 40)
            .pattern(
                "countryKey",
                self.country_key.as_deref(),
                &COUNTRY,
                "must be an ISO 3166-1 alpha-2 country code",
            );
        let sector_weights = self.sector_weights.as_deref().unwrap_or_default();
        let country_weights = self.country_weights.as_deref().unwrap_or_default();
        let (sector_key, country_key) = (self.sector_key.is_some(), self.country_key.is_some());
        validate_weights(errors, "sectorWeights", sector_key, sector_weights, false);
        validate_weights(errors, "countryWeights", country_key, country_weights, true);
    }
}

/// An axis holds one answer, a single key or weights; the weights are a composition: distinct
/// keys, each above zero, 100 % at most together. What they leave is the roll-up's "other".
fn validate_weights(
    errors: &mut Errors,
    field: &str,
    single_key: bool,
    weights: &[WeightRequest],
    country: bool,
) {
    if weights.is_empty() {
        return;
    }
    if single_key {
        let message = errors.default_message(
            "must be empty when a single key is set",
            "doit être vide quand une clé unique est renseignée",
        );
        errors.add(field, message);
    }
    if weights.len() > MAX_WEIGHTS {
        let message = errors.default_message(
            &format!("must hold at most {MAX_WEIGHTS} entries"),
            &format!("doit contenir au plus {MAX_WEIGHTS} éléments"),
        );
        errors.add(field, message);
        // Nothing past the cap is read: a huge list costs one error, not one per entry.
        return;
    }
    let mut sum = Decimal::ZERO;
    for (index, weight) in weights.iter().enumerate() {
        let key_field = format!("{field}[{index}].key");
        let percent_field = format!("{field}[{index}].percent");
        errors
            .not_null(&key_field, weight.key.as_ref())
            .not_null(&percent_field, weight.percent.as_ref());
        if let Some(key) = weight.key.as_deref() {
            if country {
                let message = "must be an ISO 3166-1 alpha-2 country code";
                errors.pattern(&key_field, Some(key), &COUNTRY, message);
            } else {
                let message = "must be a sector key: lower-case letters, digits or underscores";
                errors.pattern(&key_field, Some(key), &SECTOR_KEY, message);
            }
            if key == REMAINDER_KEY {
                let message =
                    errors.default_message("is reserved for the remainder", "est réservé au reste");
                errors.add(&key_field, message);
            }
            let seen = &weights[..index];
            if seen.iter().any(|other| other.key.as_deref() == Some(key)) {
                let message = errors.default_message("must be unique", "doit être unique");
                errors.add(&key_field, message);
            }
        }
        let Some(percent) = weight.percent else {
            continue;
        };
        if percent <= Decimal::ZERO
            || percent > Decimal::ONE_HUNDRED
            || percent.normalize().scale() > PERCENT_SCALE
        {
            let message = errors.default_message(
                "must be above 0 and at most 100, with at most 3 decimals",
                "doit être supérieur à 0 et au plus égal à 100, avec au plus 3 décimales",
            );
            errors.add(&percent_field, message);
        }
        // A percent out of range is already refused: its sum must not overflow on the way.
        sum = sum.checked_add(percent).unwrap_or(Decimal::MAX);
    }
    if sum > Decimal::ONE_HUNDRED {
        let message =
            errors.default_message("must sum to 100 at most", "doit totaliser 100 au plus");
        errors.add(field, message);
    }
}

/// HoldingClassificationResponse: every field null means no override is in force.
#[serde_with::skip_serializing_none]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HoldingClassificationResponse {
    ticker: String,
    wealth_tier: Option<WealthTier>,
    sector_key: Option<String>,
    country_key: Option<String>,
    sector_weights: Option<Vec<Weight>>,
    country_weights: Option<Vec<Weight>>,
}

async fn weights_for<'e>(
    db: impl DbExec<'e>,
    classification_id: i64,
) -> sqlx::Result<Vec<ProfileSlice>> {
    let rows: Vec<(String, String, Decimal)> = db::query_as(
        "SELECT kind, label, percent FROM holding_classification_slice \
         WHERE classification_id = $1 ORDER BY id",
    )
    .bind(classification_id)
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(kind, label, percent)| ProfileSlice {
            kind,
            label,
            percent,
        })
        .collect())
}

/// Readable, not owner-gated: looking at how a shared holding is classified is not a write.
async fn view(
    State(state): State<AppState>,
    auth: Auth,
    Path((id, ticker)): Path<(i64, String)>,
) -> AppResult<axum::Json<HoldingClassificationView>> {
    let mut conn = state.db.pool_handle();
    access::require_readable(&mut conn, id, auth.member_id).await?;
    let upper = java_trim(&ticker).to_uppercase();
    let found = find(&mut conn, auth.member_id, &upper).await?;
    let weights = match &found {
        Some(row) => weights_for(&mut conn, row.id).await?,
        None => Vec::new(),
    };
    let profile = profiles::load(&mut conn, [upper.as_str()])
        .await?
        .remove(&upper);
    Ok(axum::Json(HoldingClassificationView {
        wealth_tier: found.as_ref().and_then(|c| c.wealth_tier),
        sector_key: found.as_ref().and_then(|c| c.sector_key.clone()),
        country_key: found.as_ref().and_then(|c| c.country_key.clone()),
        sector_weights: axis(&weights, SECTOR_KIND),
        country_weights: axis(&weights, COUNTRY_KIND),
        inferred_sector_key: profile.as_ref().and_then(|p| p.sector_key.clone()),
        inferred_country_key: profile.as_ref().and_then(|p| p.country_key.clone()),
        profile_looked: profile
            .as_ref()
            .is_some_and(profiles::SecurityProfile::was_looked_up),
        ticker: upper,
    }))
}

/// Owner-gated: a co-owner must not rewrite how someone else's holdings are counted.
async fn classify(
    State(state): State<AppState>,
    auth: Auth,
    Path((id, ticker)): Path<(i64, String)>,
    Json(request): Json<HoldingClassificationRequest>,
) -> AppResult<axum::Json<HoldingClassificationResponse>> {
    let upper = java_trim(&ticker).to_uppercase();
    if upper.is_empty() || upper.chars().count() > 100 {
        return Err(crate::error::AppError::BadRequest(
            "Invalid ticker".to_owned(),
        ));
    }
    let mut tx = state.db.begin().await?;
    access::require_owner(&mut tx.as_handle(), id, auth.member_id).await?;
    let existing = find(&mut tx, auth.member_id, &upper).await?;
    // Stored at the column's scale, so both engines answer the same digits.
    let slices: Vec<ProfileSlice> = [
        (SECTOR_KIND, request.sector_weights.unwrap_or_default()),
        (COUNTRY_KIND, request.country_weights.unwrap_or_default()),
    ]
    .into_iter()
    .flat_map(|(kind, weights)| {
        // Validation refused a weight without its key or its percent.
        weights.into_iter().filter_map(move |weight| {
            Some(ProfileSlice {
                kind: kind.to_owned(),
                label: weight.key?,
                percent: set_scale(weight.percent?, PERCENT_SCALE, HALF_UP),
            })
        })
    })
    .collect();
    if request.wealth_tier.is_none()
        && request.sector_key.is_none()
        && request.country_key.is_none()
        && slices.is_empty()
    {
        // Every field cleared means "stop overriding": drop the row rather than keep a blank.
        // Its weights go with it (ON DELETE CASCADE).
        if let Some(row) = existing {
            db::query("DELETE FROM holding_classification WHERE id = $1")
                .bind(row.id)
                .execute(&mut tx)
                .await?;
        }
        tx.commit().await?;
        return Ok(axum::Json(HoldingClassificationResponse {
            ticker: upper,
            wealth_tier: None,
            sector_key: None,
            country_key: None,
            sector_weights: None,
            country_weights: None,
        }));
    }
    let now = state.clock.now();
    let saved: HoldingClassification = match existing {
        Some(row) => db::query_as(&format!(
            "UPDATE holding_classification SET ticker = $2, wealth_tier = $3, sector_key = $4, \
             country_key = $5, updated_at = $6 WHERE id = $1 RETURNING {COLUMNS}"
        ))
        .bind(row.id)
        .bind(&upper)
        .bind(request.wealth_tier)
        .bind(&request.sector_key)
        .bind(&request.country_key)
        .bind(now)
        .fetch_one(&mut tx)
        .await?,
        None => db::query_as(&format!(
            "INSERT INTO holding_classification (member_id, ticker, wealth_tier, sector_key, country_key, \
             created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING {COLUMNS}"
        ))
        .bind(auth.member_id)
        .bind(&upper)
        .bind(request.wealth_tier)
        .bind(&request.sector_key)
        .bind(&request.country_key)
        .bind(now)
        .fetch_one(&mut tx)
        .await?,
    };
    // A PUT states the whole override: the weights it does not carry are gone.
    db::query("DELETE FROM holding_classification_slice WHERE classification_id = $1")
        .bind(saved.id)
        .execute(&mut tx)
        .await?;
    for slice in &slices {
        db::query(
            "INSERT INTO holding_classification_slice (classification_id, kind, label, percent) \
             VALUES ($1, $2, $3, $4)",
        )
        .bind(saved.id)
        .bind(&slice.kind)
        .bind(&slice.label)
        .bind(slice.percent)
        .execute(&mut tx)
        .await?;
    }
    tx.commit().await?;
    Ok(axum::Json(HoldingClassificationResponse {
        ticker: saved.ticker,
        wealth_tier: saved.wealth_tier,
        sector_key: saved.sector_key,
        country_key: saved.country_key,
        sector_weights: axis(&slices, SECTOR_KIND),
        country_weights: axis(&slices, COUNTRY_KIND),
    }))
}
