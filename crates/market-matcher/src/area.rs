//! Service areas that are checked once and then asked about many points.
//!
//! `service_area::contains` checks the whole outline again for every point, which is too slow for
//! thousands of pairs. A test below keeps the answers equal to it.
use iris_market_core::service_area::{self, Bounds, Geometry, Point, Polygon, Ring};

const EPSILON: f64 = 1e-10;

pub(crate) struct Area<'a> {
    polygons: &'a [Polygon],
    bounds: Bounds,
}
impl<'a> Area<'a> {
    /// `None` when the outline is not a valid service area.
    pub fn new(area: &'a Geometry) -> Option<Self> {
        Some(Self {
            bounds: service_area::bounds(area).ok()?,
            polygons: match area {
                Geometry::Polygon(polygon) => std::slice::from_ref(polygon),
                Geometry::MultiPolygon(polygons) => polygons,
            },
        })
    }

    pub fn contains(&self, point: Point) -> bool {
        let [west, south, east, north] = self.bounds;
        // The outline itself counts, with the same tolerance as the core.
        (west - EPSILON..=east + EPSILON).contains(&point[0])
            && (south - EPSILON..=north + EPSILON).contains(&point[1])
            && self.polygons.iter().any(|polygon| {
                side(point, &polygon[0]) >= 0 && polygon[1..].iter().all(|h| side(point, h) < 0)
            })
    }
}

/// -1 outside, 0 on the line, 1 inside.
fn side(p: Point, ring: &Ring) -> i8 {
    let mut inside = false;
    for edge in ring.windows(2) {
        let (a, b) = (edge[0], edge[1]);
        if on_line(p, a, b) {
            return 0;
        }
        if (a[1] > p[1]) != (b[1] > p[1])
            && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]
        {
            inside = !inside;
        }
    }
    if inside { 1 } else { -1 }
}

fn on_line(p: Point, a: Point, b: Point) -> bool {
    let within = |i: usize| p[i] >= a[i].min(b[i]) - EPSILON && p[i] <= a[i].max(b[i]) + EPSILON;
    let cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
    within(0) && within(1) && cross.abs() <= EPSILON * (b[0] - a[0]).hypot(b[1] - a[1])
}

pub(crate) fn valid_point(p: Point) -> bool {
    p.iter().all(|v| v.is_finite())
        && (-180.0..=180.0).contains(&p[0])
        && (-90.0..=90.0).contains(&p[1])
}

/// Kilometres in a straight line over the ground.
pub(crate) fn distance_km(a: Point, b: Point) -> f64 {
    let (from, to) = (a[1].to_radians(), b[1].to_radians());
    let half = |degrees: f64| (degrees.to_radians() / 2.0).sin().powi(2);
    let h = half(b[1] - a[1]) + from.cos() * to.cos() * half(b[0] - a[0]);
    2.0 * 6371.0088 * h.sqrt().min(1.0).asin()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn geometry(value: serde_json::Value) -> Geometry {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn answers_match_the_core_everywhere() {
        let areas = [
            service_area::circle([24.94, 60.17], 5.0).unwrap(),
            // A square with a square hole.
            geometry(json!({"type":"Polygon","coordinates":[
                [[24.0,60.0],[25.0,60.0],[25.0,61.0],[24.0,61.0],[24.0,60.0]],
                [[24.4,60.4],[24.6,60.4],[24.6,60.6],[24.4,60.6],[24.4,60.4]]]})),
            // Two islands, one of them concave.
            geometry(json!({"type":"MultiPolygon","coordinates":[
                [[[24.0,60.0],[24.2,60.0],[24.2,60.2],[24.1,60.05],[24.0,60.2],[24.0,60.0]]],
                [[[24.5,60.5],[25.0,60.5],[24.75,61.0],[24.5,60.5]]]]})),
        ];
        let mut inside = 0;
        for area in &areas {
            let fast = Area::new(area).unwrap();
            for x in 0..=60 {
                for y in 0..=60 {
                    // Steps of 0.02 also land exactly on corners, edges and hole edges.
                    let point = [23.9 + f64::from(x) * 0.02, 59.9 + f64::from(y) * 0.02];
                    let expected = service_area::contains(area, point);
                    assert_eq!(fast.contains(point), expected, "{point:?}");
                    inside += usize::from(expected);
                }
            }
        }
        assert!(inside > 500, "{inside}");
    }

    #[test]
    fn distances_are_right_near_home_and_across_the_date_line() {
        let helsinki_tallinn = distance_km([24.9384, 60.1699], [24.7536, 59.4370]);
        assert!((helsinki_tallinn - 82.0).abs() < 1.0, "{helsinki_tallinn}");
        assert!(distance_km([179.9, 0.0], [-179.9, 0.0]) < 23.0);
        assert!((distance_km([0.0, 90.0], [0.0, -90.0]) - 20015.0).abs() < 1.0);
        assert_eq!(distance_km([1.0, 1.0], [1.0, 1.0]), 0.0);
    }
}
