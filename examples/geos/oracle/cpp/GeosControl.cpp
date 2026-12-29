#include <geos_c.h>
#include <geos/dissolve/LineDissolver.h>
#include <geos/geom/Geometry.h>
#include <geos/geom/GeometryFactory.h>
#include <geos/geom/IntersectionMatrix.h>
#include <geos/geom/PrecisionModel.h>
#include <geos/geom/prep/PreparedGeometry.h>
#include <geos/geom/prep/PreparedGeometryFactory.h>
#include <geos/geom/util/Densifier.h>
#include <geos/io/WKBReader.h>
#include <geos/io/WKBWriter.h>
#include <geos/io/WKTReader.h>
#include <geos/io/WKTWriter.h>
#include <geos/operation/buffer/BufferBuilder.h>
#include <geos/operation/buffer/BufferOp.h>
#include <geos/operation/buffer/BufferParameters.h>
#include <geos/operation/linemerge/LineMerger.h>
#include <geos/operation/overlayng/OverlayNG.h>
#include <geos/operation/overlayng/OverlayNGRobust.h>
#include <geos/operation/overlayng/UnaryUnionNG.h>
#include <geos/operation/polygonize/BuildArea.h>
#include <geos/operation/polygonize/Polygonizer.h>
#include <geos/operation/split/GeometrySplitter.h>
#include <geos/operation/valid/IsValidOp.h>
#include <geos/operation/valid/MakeValid.h>
#include <geos/precision/MinimumClearance.h>
#include <geos/shape/fractal/MortonCode.h>
#include <geos/simplify/DouglasPeuckerSimplifier.h>
#include <geos/simplify/TopologyPreservingSimplifier.h>
#include <geos/util/UnsupportedOperationException.h>
#include <geos/vend/include_nlohmann_json.hpp>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <iomanip>
#include <iostream>
#include <limits>
#include <memory>
#include <sstream>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

using json = geos_nlohmann::json;
using geos::geom::Geometry;
using geos::geom::GeometryFactory;
using geos::geom::PrecisionModel;
using geos::geom::prep::PreparedGeometry;
using geos::geom::prep::PreparedGeometryFactory;
using geos::operation::overlayng::OverlayNG;
using geos::operation::overlayng::OverlayNGRobust;
using geos::operation::overlayng::UnaryUnionNG;

namespace {

constexpr const char* PROTOCOL_VERSION = "geos-oracle-v1";

struct ContextState {
    GEOSContextHandle_t handle = nullptr;
    std::string lastError;

    ContextState() {
        handle = GEOS_init_r();
        GEOSContext_setNoticeMessageHandler_r(handle, &noticeHandler, this);
        GEOSContext_setErrorMessageHandler_r(handle, &errorHandler, this);
    }

    ~ContextState() {
        if (handle) {
            GEOS_finish_r(handle);
        }
    }

    ContextState(const ContextState&) = delete;
    ContextState& operator=(const ContextState&) = delete;

    static void noticeHandler(const char*, void*) {}

    static void errorHandler(const char* message, void* userdata) {
        auto* state = static_cast<ContextState*>(userdata);
        if (state && message) {
            state->lastError = message;
        }
    }

    std::string takeError(const char* fallback) {
        if (!lastError.empty()) {
            std::string out = lastError;
            lastError.clear();
            return out;
        }
        return fallback;
    }
};

struct CGeomDeleter {
    GEOSContextHandle_t handle = nullptr;
    void operator()(GEOSGeometry* g) const {
        if (g && handle) {
            GEOSGeom_destroy_r(handle, g);
        }
    }
};

using CGeomPtr = std::unique_ptr<GEOSGeometry, CGeomDeleter>;

CGeomPtr wrapCGeom(GEOSContextHandle_t h, GEOSGeometry* g) {
    return CGeomPtr(g, CGeomDeleter{h});
}

struct CPrepDeleter {
    GEOSContextHandle_t handle = nullptr;
    void operator()(const GEOSPreparedGeometry* g) const {
        if (g && handle) {
            GEOSPreparedGeom_destroy_r(handle, g);
        }
    }
};

using CPrepPtr = std::unique_ptr<const GEOSPreparedGeometry, CPrepDeleter>;

std::string takeCString(GEOSContextHandle_t h, char* ptr) {
    if (!ptr) {
        return {};
    }
    std::string out(ptr);
    GEOSFree_r(h, ptr);
    return out;
}

json jsonNumber(double value) {
    if (std::isnan(value)) {
        return "NaN";
    }
    if (std::isinf(value)) {
        return value > 0 ? "Inf" : "-Inf";
    }
    if (value == 0.0) {
        return 0.0;
    }
    return value;
}

std::string trim(const std::string& input) {
    std::size_t start = input.find_first_not_of(" \t\r\n");
    if (start == std::string::npos) {
        return {};
    }
    std::size_t end = input.find_last_not_of(" \t\r\n");
    return input.substr(start, end - start + 1);
}

std::string toLower(std::string value) {
    std::transform(value.begin(), value.end(), value.begin(),
        [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return value;
}

std::string formatCppGeom(const Geometry* g) {
    geos::io::WKTWriter writer;
    writer.setRoundingPrecision(16);
    writer.setTrim(true);
    writer.setOutputDimension(4);
    return writer.write(g);
}

std::string formatCGeom(GEOSContextHandle_t h, const GEOSGeometry* g, bool normalize) {
    CGeomPtr copy = wrapCGeom(h, GEOSGeom_clone_r(h, g));
    if (!copy) {
        return {};
    }
    if (normalize) {
        GEOSNormalize_r(h, copy.get());
    }
    GEOSWKTWriter* writer = GEOSWKTWriter_create_r(h);
    GEOSWKTWriter_setRoundingPrecision_r(h, writer, 16);
    GEOSWKTWriter_setTrim_r(h, writer, 1);
    GEOSWKTWriter_setOutputDimension_r(h, writer, 4);
    char* raw = GEOSWKTWriter_write_r(h, writer, copy.get());
    GEOSWKTWriter_destroy_r(h, writer);
    return takeCString(h, raw);
}

bool checkCppValid(const Geometry* g) {
    geos::operation::valid::IsValidOp op(g);
    try {
        return op.isValid();
    } catch (const geos::util::UnsupportedOperationException& ex) {
        if (g->hasCurvedComponents() &&
            std::string(ex.what()).find("Curved types not supported") != std::string::npos) {
            return true;
        }
        throw;
    }
}

bool hasCurvedComponentC(GEOSContextHandle_t h, const GEOSGeometry* g) {
    if (!g) return false;
    int typeId = GEOSGeomTypeId_r(h, g);
    if (typeId >= GEOS_CIRCULARSTRING) return true;
    if (typeId == GEOS_GEOMETRYCOLLECTION) {
        int n = GEOSGetNumGeometries_r(h, g);
        for (int i = 0; i < n; ++i) {
            if (hasCurvedComponentC(h, GEOSGetGeometryN_r(h, g, i))) return true;
        }
    }
    return false;
}

bool checkTriBool(ContextState& ctx, char rc, const char* op) {
    if (rc == 2) {
        throw std::runtime_error(ctx.takeError(op));
    }
    return rc == 1;
}

bool checkCValid(ContextState& ctx, const GEOSGeometry* g) {
    if (hasCurvedComponentC(ctx.handle, g)) {
        return true;
    }
    return checkTriBool(ctx, GEOSisValid_r(ctx.handle, g), "GEOSisValid_r failed");
}

std::unique_ptr<PrecisionModel> buildPrecisionModel(const json& req) {
    if (!req.contains("precision") || req["precision"].is_null()) {
        return std::make_unique<PrecisionModel>();
    }
    const json& prec = req["precision"];
    std::string type = prec.value("type", "FLOATING");
    if (type == "FIXED" && prec.contains("scale")) {
        return std::make_unique<PrecisionModel>(prec["scale"].get<double>());
    }
    if (type == "FLOATING_SINGLE") {
        return std::make_unique<PrecisionModel>(PrecisionModel::FLOATING_SINGLE);
    }
    return std::make_unique<PrecisionModel>();
}

std::unique_ptr<Geometry> parseCppGeom(const GeometryFactory* factory, const std::string& raw, const std::string& format) {
    std::string text = trim(raw);
    if (format == "hexwkb" || (format == "auto" && !text.empty() && text[0] == '0')) {
        geos::io::WKBReader reader(*factory);
        std::istringstream is(text);
        return reader.readHEX(is);
    }
    geos::io::WKTReader reader(factory);
    return reader.read(text);
}

CGeomPtr parseCGeom(ContextState& ctx, const std::string& raw, const std::string& format, bool fixStructure = false) {
    ctx.lastError.clear();
    std::string text = trim(raw);
    if (text.empty()) {
        ctx.lastError = "Empty geometry input";
        return wrapCGeom(ctx.handle, nullptr);
    }
    if (format == "hexwkb" || (format == "auto" && text[0] == '0')) {
        GEOSWKBReader* reader = GEOSWKBReader_create_r(ctx.handle);
        if (fixStructure) {
            GEOSWKBReader_setFixStructure_r(ctx.handle, reader, 1);
        }
        GEOSGeometry* g = GEOSWKBReader_readHEX_r(
            ctx.handle, reader, reinterpret_cast<const unsigned char*>(text.data()), text.size());
        GEOSWKBReader_destroy_r(ctx.handle, reader);
        return wrapCGeom(ctx.handle, g);
    }
    if (format == "geojson") {
        GEOSGeoJSONReader* reader = GEOSGeoJSONReader_create_r(ctx.handle);
        GEOSGeometry* g = GEOSGeoJSONReader_readGeometry_r(ctx.handle, reader, text.c_str());
        GEOSGeoJSONReader_destroy_r(ctx.handle, reader);
        return wrapCGeom(ctx.handle, g);
    }
    GEOSWKTReader* reader = GEOSWKTReader_create_r(ctx.handle);
    if (fixStructure) {
        GEOSWKTReader_setFixStructure_r(ctx.handle, reader, 1);
    }
    GEOSGeometry* g = GEOSWKTReader_read_r(ctx.handle, reader, text.c_str());
    GEOSWKTReader_destroy_r(ctx.handle, reader);
    return wrapCGeom(ctx.handle, g);
}

json geometryMetaCpp(const Geometry* g) {
    json meta = {
        {"typeName", g->getGeometryType()},
        {"empty", g->isEmpty()},
        {"dim", static_cast<int>(g->getDimension())},
        {"coordDim", static_cast<int>(g->getCoordinateDimension())},
        {"hasZ", g->hasZ()},
        {"hasM", g->hasM()},
        {"numPoints", g->getNumPoints()},
        {"numGeometries", g->getNumGeometries()},
        {"area", jsonNumber(g->getArea())},
        {"length", jsonNumber(g->getLength())},
    };
    const auto* env = g->getEnvelopeInternal();
    if (env && !env->isNull()) {
        meta["bbox"] = {
            jsonNumber(env->getMinX()),
            jsonNumber(env->getMinY()),
            jsonNumber(env->getMaxX()),
            jsonNumber(env->getMaxY()),
        };
    } else {
        meta["bbox"] = nullptr;
    }
    return meta;
}

json geometryMetaC(GEOSContextHandle_t h, const GEOSGeometry* g) {
    double area = 0.0;
    double length = 0.0;
    GEOSArea_r(h, g, &area);
    GEOSLength_r(h, g, &length);
    double xmin = 0.0, ymin = 0.0, xmax = 0.0, ymax = 0.0;
    int hasExtent = GEOSGeom_getExtent_r(h, g, &xmin, &ymin, &xmax, &ymax);
    json meta = {
        {"typeName", takeCString(h, GEOSGeomType_r(h, g))},
        {"empty", GEOSisEmpty_r(h, g) == 1},
        {"dim", GEOSGeom_getDimensions_r(h, g)},
        {"coordDim", GEOSGeom_getCoordinateDimension_r(h, g)},
        {"hasZ", GEOSHasZ_r(h, g) == 1},
        {"hasM", GEOSHasM_r(h, g) == 1},
        {"numPoints", GEOSGetNumCoordinates_r(h, g)},
        {"numGeometries", GEOSGetNumGeometries_r(h, g)},
        {"area", jsonNumber(area)},
        {"length", jsonNumber(length)},
    };
    if (hasExtent == 1 && GEOSisEmpty_r(h, g) == 0) {
        meta["bbox"] = {jsonNumber(xmin), jsonNumber(ymin), jsonNumber(xmax), jsonNumber(ymax)};
    } else {
        meta["bbox"] = nullptr;
    }
    return meta;
}

json makeGeomResponseCpp(const std::string& id, const Geometry& result, bool normalizeOut, bool checkValid) {
    std::unique_ptr<Geometry> copy = result.clone();
    if (normalizeOut) {
        copy->normalize();
    }
    json resp = {
        {"id", id},
        {"ok", true},
        {"kind", "geometry"},
        {"wkt", formatCppGeom(copy.get())},
        {"meta", geometryMetaCpp(copy.get())},
    };
    if (checkValid) {
        resp["outputValid"] = checkCppValid(copy.get());
    }
    return resp;
}

json makeGeomResponseC(ContextState& ctx, const std::string& id, const GEOSGeometry* result, bool normalizeOut, bool checkValid) {
    if (!result) {
        return {{"id", id}, {"ok", false}, {"error", ctx.takeError("GEOS operation returned NULL")}};
    }
    json resp = {
        {"id", id},
        {"ok", true},
        {"kind", "geometry"},
        {"wkt", formatCGeom(ctx.handle, result, normalizeOut)},
        {"meta", geometryMetaC(ctx.handle, result)},
    };
    if (checkValid) {
        resp["outputValid"] = checkCValid(ctx, result);
    }
    return resp;
}

bool isXmlOp(const std::string& op) {
    static const std::vector<std::string> ops = {
        "relate", "isvalid", "issimple", "intersects", "contains", "overlaps",
        "within", "touches", "crosses", "disjoint", "covers", "coveredby",
        "equalstopo", "equalsexact", "equalsnorm", "iswithindistance",
        "intersection", "intersectionng", "intersectionsin", "union", "unionng",
        "difference", "differenceng", "symdifference", "symdifferenceng",
        "intersectionsr", "unionsr", "differencesr", "symdifferencesr",
        "densify", "getboundary", "getcentroid", "convexhull",
        "buffer", "buffermitredjoin", "buffersinglesided", "getinteriorpoint",
        "polygonize", "linemerge", "overlayareatest", "unionlength", "unionarea",
        "areatest", "distance", "minclearance", "minclearanceline",
        "buildarea", "makevalid", "simplifydp", "simplifytp", "split",
        "line_dissolve"
    };
    return std::find(ops.begin(), ops.end(), op) != ops.end();
}

json executeXmlOp(const json& req) {
    std::string id = req.at("id").get<std::string>();
    std::string op = toLower(req.at("op").get<std::string>());
    const json& params = req.contains("params") && req["params"].is_object() ? req["params"] : json::object();
    bool prepared = req.value("prepared", false);
    bool checkValid = req.value("checkValidOutput", false);
    std::string fmtA = req.value("formatA", "auto");
    std::string fmtB = req.value("formatB", "auto");

    auto pm = buildPrecisionModel(req);
    auto factory = GeometryFactory::create(pm.get());

    std::unique_ptr<Geometry> gA = parseCppGeom(factory.get(), req.at("a").get<std::string>(), fmtA);
    std::unique_ptr<Geometry> gB;
    if (req.contains("b") && !req["b"].is_null()) {
        gB = parseCppGeom(factory.get(), req["b"].get<std::string>(), fmtB);
    }

    auto prep = [](const Geometry* g) {
        return PreparedGeometryFactory::prepare(g);
    };

    if (op == "relate") {
        std::string pattern = params.at("pattern").get<std::string>();
        std::unique_ptr<geos::geom::IntersectionMatrix> im(gA->relate(gB.get()));
        return {{"id", id}, {"ok", true}, {"kind", "bool"}, {"value", im->matches(pattern)}};
    }
    if (op == "isvalid") {
        return {{"id", id}, {"ok", true}, {"kind", "bool"}, {"value", gA->isValid()}};
    }
    if (op == "issimple") {
        return {{"id", id}, {"ok", true}, {"kind", "bool"}, {"value", gA->isSimple()}};
    }
    if (op == "intersects") {
        bool v = prepared ? prep(gA.get())->intersects(gB.get()) : gA->intersects(gB.get());
        return {{"id", id}, {"ok", true}, {"kind", "bool"}, {"value", v}};
    }
    if (op == "contains") {
        bool v = prepared ? prep(gA.get())->contains(gB.get()) : gA->contains(gB.get());
        return {{"id", id}, {"ok", true}, {"kind", "bool"}, {"value", v}};
    }
    if (op == "overlaps") {
        bool v = prepared ? prep(gA.get())->overlaps(gB.get()) : gA->overlaps(gB.get());
        return {{"id", id}, {"ok", true}, {"kind", "bool"}, {"value", v}};
    }
    if (op == "within") {
        bool v = prepared ? prep(gA.get())->within(gB.get()) : gA->within(gB.get());
        return {{"id", id}, {"ok", true}, {"kind", "bool"}, {"value", v}};
    }
    if (op == "touches") {
        bool v = prepared ? prep(gA.get())->touches(gB.get()) : gA->touches(gB.get());
        return {{"id", id}, {"ok", true}, {"kind", "bool"}, {"value", v}};
    }
    if (op == "crosses") {
        bool v = prepared ? prep(gA.get())->crosses(gB.get()) : gA->crosses(gB.get());
        return {{"id", id}, {"ok", true}, {"kind", "bool"}, {"value", v}};
    }
    if (op == "disjoint") {
        bool v = prepared ? prep(gA.get())->disjoint(gB.get()) : gA->disjoint(gB.get());
        return {{"id", id}, {"ok", true}, {"kind", "bool"}, {"value", v}};
    }
    if (op == "covers") {
        bool v = prepared ? prep(gA.get())->covers(gB.get()) : gA->covers(gB.get());
        return {{"id", id}, {"ok", true}, {"kind", "bool"}, {"value", v}};
    }
    if (op == "coveredby") {
        bool v = prepared ? prep(gA.get())->coveredBy(gB.get()) : gA->coveredBy(gB.get());
        return {{"id", id}, {"ok", true}, {"kind", "bool"}, {"value", v}};
    }
    if (op == "equalstopo") {
        return {{"id", id}, {"ok", true}, {"kind", "bool"}, {"value", gA->equals(gB.get())}};
    }
    if (op == "equalsexact") {
        bool v = params.contains("tolerance")
            ? gA->equalsExact(gB.get(), params["tolerance"].get<double>())
            : gA->equalsExact(gB.get());
        return {{"id", id}, {"ok", true}, {"kind", "bool"}, {"value", v}};
    }
    if (op == "equalsnorm") {
        gA->normalize();
        gB->normalize();
        return {{"id", id}, {"ok", true}, {"kind", "bool"}, {"value", gA->equalsExact(gB.get())}};
    }
    if (op == "iswithindistance") {
        double dist = params.at("distance").get<double>();
        return {{"id", id}, {"ok", true}, {"kind", "bool"}, {"value", gA->isWithinDistance(gB.get(), dist)}};
    }
    if (op == "intersection" || op == "intersectionng" || op == "intersectionsin") {
        auto res = gA->intersection(gB.get());
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "union" || op == "unionng") {
        auto res = gB ? gA->Union(gB.get()) : gA->Union();
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "difference" || op == "differenceng") {
        auto res = gA->difference(gB.get());
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "symdifference" || op == "symdifferenceng") {
        auto res = gA->symDifference(gB.get());
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "intersectionsr") {
        PrecisionModel sr(params.value("scale", 1.0));
        auto res = OverlayNG::overlay(gA.get(), gB.get(), OverlayNG::INTERSECTION, &sr);
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "unionsr") {
        PrecisionModel sr(params.value("scale", 1.0));
        auto res = gB
            ? OverlayNG::overlay(gA.get(), gB.get(), OverlayNG::UNION, &sr)
            : UnaryUnionNG::Union(gA.get(), sr);
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "differencesr") {
        PrecisionModel sr(params.value("scale", 1.0));
        auto res = OverlayNG::overlay(gA.get(), gB.get(), OverlayNG::DIFFERENCE, &sr);
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "symdifferencesr") {
        PrecisionModel sr(params.value("scale", 1.0));
        auto res = OverlayNG::overlay(gA.get(), gB.get(), OverlayNG::SYMDIFFERENCE, &sr);
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "densify") {
        geos::geom::util::Densifier den(gA.get());
        den.setDistanceTolerance(params.at("tolerance").get<double>());
        auto res = den.getResultGeometry();
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "getboundary") {
        auto res = gA->getBoundary();
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "getcentroid") {
        auto res = gA->getCentroid();
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "convexhull") {
        auto res = gA->convexHull();
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "getinteriorpoint") {
        auto res = gA->getInteriorPoint();
        if (!res) {
            res = factory->createPoint();
        }
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "buffer") {
        double dist = params.at("distance").get<double>();
        geos::operation::buffer::BufferParameters bp;
        if (params.contains("quadrantSegments")) {
            bp.setQuadrantSegments(params["quadrantSegments"].get<int>());
        }
        geos::operation::buffer::BufferOp bop(gA.get(), bp);
        auto res = bop.getResultGeometry(dist);
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "buffermitredjoin") {
        double dist = params.at("distance").get<double>();
        geos::operation::buffer::BufferParameters bp;
        bp.setJoinStyle(geos::operation::buffer::BufferParameters::JOIN_MITRE);
        if (params.contains("quadrantSegments")) {
            bp.setQuadrantSegments(params["quadrantSegments"].get<int>());
        }
        geos::operation::buffer::BufferOp bop(gA.get(), bp);
        auto res = bop.getResultGeometry(dist);
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "buffersinglesided") {
        double dist = params.at("distance").get<double>();
        geos::operation::buffer::BufferParameters bp;
        bp.setJoinStyle(geos::operation::buffer::BufferParameters::JOIN_ROUND);
        if (params.contains("quadrantSegments")) {
            bp.setQuadrantSegments(params["quadrantSegments"].get<int>());
        }
        bool leftSide = params.value("leftSide", true);
        geos::operation::buffer::BufferBuilder bb(bp);
        auto res = bb.bufferLineSingleSided(gA.get(), dist, leftSide);
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "polygonize") {
        geos::operation::polygonize::Polygonizer plgnzr;
        plgnzr.add(gA.get());
        auto polys = plgnzr.getPolygons();
        auto res = factory->createGeometryCollection(std::move(polys));
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "linemerge") {
        geos::operation::linemerge::LineMerger merger;
        merger.add(gA.get());
        auto lines = merger.getMergedLineStrings();
        auto res = factory->createGeometryCollection(std::move(lines));
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "line_dissolve") {
        auto res = geos::dissolve::LineDissolver::dissolve(gA.get());
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "buildarea") {
        auto res = geos::operation::polygonize::BuildArea().build(gA.get());
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "makevalid") {
        auto res = geos::operation::valid::MakeValid().build(gA.get());
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "simplifydp") {
        auto res = geos::simplify::DouglasPeuckerSimplifier::simplify(gA.get(), params.at("tolerance").get<double>());
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "simplifytp") {
        auto res = geos::simplify::TopologyPreservingSimplifier::simplify(gA.get(), params.at("tolerance").get<double>());
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "split") {
        auto res = geos::operation::split::GeometrySplitter::split(*gA, *gB);
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "distance") {
        return {{"id", id}, {"ok", true}, {"kind", "number"}, {"value", jsonNumber(gA->distance(gB.get()))}};
    }
    if (op == "minclearance") {
        geos::precision::MinimumClearance mc(gA.get());
        double d = mc.getDistance();
        return {{"id", id}, {"ok", true}, {"kind", "number"}, {"value", jsonNumber(d)}};
    }
    if (op == "minclearanceline") {
        geos::precision::MinimumClearance mc(gA.get());
        auto res = mc.getLine();
        return makeGeomResponseCpp(id, *res, true, checkValid);
    }
    if (op == "unionlength") {
        return {{"id", id}, {"ok", true}, {"kind", "number"}, {"value", jsonNumber(OverlayNGRobust::Union(gA.get())->getLength())}};
    }
    if (op == "unionarea") {
        return {{"id", id}, {"ok", true}, {"kind", "number"}, {"value", jsonNumber(OverlayNGRobust::Union(gA.get())->getArea())}};
    }
    if (op == "overlayareatest") {
        double areaA = gA ? gA->getArea() : 0.0;
        double areaB = gB ? gB->getArea() : 0.0;
        double score = 0.0;
        double areaU = 0.0, areaI = 0.0, areaDab = 0.0, areaDba = 0.0, areaSD = 0.0;
        bool validOut = true;
        if (areaA > 0.0 && areaB > 0.0) {
            auto gU = OverlayNGRobust::Union(gA.get(), gB.get());
            auto gI = OverlayNGRobust::Intersection(gA.get(), gB.get());
            auto gDab = OverlayNGRobust::Difference(gA.get(), gB.get());
            auto gDba = OverlayNGRobust::Difference(gB.get(), gA.get());
            auto gSD = OverlayNGRobust::SymDifference(gA.get(), gB.get());
            if (checkValid) {
                validOut = checkCppValid(gU.get()) && checkCppValid(gI.get()) &&
                    checkCppValid(gDab.get()) && checkCppValid(gDba.get()) && checkCppValid(gSD.get());
            }
            areaU = gU->getArea();
            areaI = gI->getArea();
            areaDab = gDab->getArea();
            areaDba = gDba->getArea();
            areaSD = gSD->getArea();
            double maxDelta = 0.0;
            maxDelta = std::max(maxDelta, std::abs(areaA - areaI - areaDab));
            maxDelta = std::max(maxDelta, std::abs(areaB - areaI - areaDba));
            maxDelta = std::max(maxDelta, std::abs(areaDab + areaDba - areaSD));
            maxDelta = std::max(maxDelta, std::abs(areaI + areaSD - areaU));
            maxDelta = std::max(maxDelta, std::abs(areaU - areaI - areaDab - areaDba));
            score = maxDelta / (areaA + areaB);
        }
        return {
            {"id", id},
            {"ok", true},
            {"kind", "json"},
            {"outputValid", validOut},
            {"value", {
                {"valid", score < 1e-6},
                {"score", jsonNumber(score)},
                {"areaU", jsonNumber(areaU)},
                {"areaI", jsonNumber(areaI)},
                {"areaDab", jsonNumber(areaDab)},
                {"areaDba", jsonNumber(areaDba)},
                {"areaSD", jsonNumber(areaSD)},
            }},
        };
    }
    if (op == "areatest") {
        auto gI = gA->intersection(gB.get());
        auto gDab = gA->difference(gB.get());
        auto gDba = gB->difference(gA.get());
        auto gSD = gA->symDifference(gB.get());
        auto gU = gA->Union(gB.get());
        bool validOut = true;
        if (checkValid) {
            validOut = checkCppValid(gI.get()) && checkCppValid(gDab.get()) &&
                checkCppValid(gDba.get()) && checkCppValid(gSD.get()) && checkCppValid(gU.get());
        }
        double areaA = gA->getArea();
        double areaB = gB->getArea();
        double areaI = gI->getArea();
        double areaDab = gDab->getArea();
        double areaDba = gDba->getArea();
        double areaSD = gSD->getArea();
        double areaU = gU->getArea();
        double maxDiff = 0.0;
        maxDiff = std::max(maxDiff, std::fabs(areaA - areaI - areaDab));
        maxDiff = std::max(maxDiff, std::fabs(areaB - areaI - areaDba));
        maxDiff = std::max(maxDiff, std::fabs(areaDab + areaDba - areaSD));
        maxDiff = std::max(maxDiff, std::fabs(areaI + areaSD - areaU));
        return {
            {"id", id},
            {"ok", true},
            {"kind", "json"},
            {"outputValid", validOut},
            {"value", {
                {"score", jsonNumber(maxDiff)},
                {"areaU", jsonNumber(areaU)},
                {"areaI", jsonNumber(areaI)},
                {"areaDab", jsonNumber(areaDab)},
                {"areaDba", jsonNumber(areaDba)},
                {"areaSD", jsonNumber(areaSD)},
            }},
        };
    }
    return {{"id", id}, {"ok", false}, {"error", "Unknown XML op: " + op}};
}

int parseCapStyle(const std::string& style) {
    if (style == "flat") return GEOSBUF_CAP_FLAT;
    if (style == "square") return GEOSBUF_CAP_SQUARE;
    return GEOSBUF_CAP_ROUND;
}

int parseJoinStyle(const std::string& style) {
    if (style == "mitre") return GEOSBUF_JOIN_MITRE;
    if (style == "bevel") return GEOSBUF_JOIN_BEVEL;
    return GEOSBUF_JOIN_ROUND;
}

int parseBoundaryRule(const std::string& rule) {
    if (rule == "endpoint") return GEOSRELATE_BNR_ENDPOINT;
    if (rule == "multivalent_endpoint") return GEOSRELATE_BNR_MULTIVALENT_ENDPOINT;
    if (rule == "monovalent_endpoint") return GEOSRELATE_BNR_MONOVALENT_ENDPOINT;
    return GEOSRELATE_BNR_MOD2;
}

int parseOverlapMerge(const std::string& strategy) {
    if (strategy == "max_area") return GEOS_MERGE_MAX_AREA;
    if (strategy == "min_area") return GEOS_MERGE_MIN_AREA;
    if (strategy == "min_index") return GEOS_MERGE_MIN_INDEX;
    return GEOS_MERGE_LONGEST_BORDER;
}

json clusterInfoToJson(GEOSContextHandle_t h, GEOSClusterInfo* info, std::size_t inputCount) {
    std::size_t numClusters = GEOSClusterInfo_getNumClusters_r(h, info);
    size_t* assignments = GEOSClusterInfo_getClustersForInputs_r(h, info);
    json assignArr = json::array();
    for (std::size_t i = 0; i < inputCount; ++i) {
        if (assignments[i] == std::numeric_limits<size_t>::max()) {
            assignArr.push_back(-1);
        } else {
            assignArr.push_back(static_cast<int64_t>(assignments[i]));
        }
    }
    GEOSFree_r(h, assignments);
    json clusters = json::array();
    for (std::size_t c = 0; c < numClusters; ++c) {
        std::size_t sz = GEOSClusterInfo_getClusterSize_r(h, info, c);
        const size_t* members = GEOSClusterInfo_getInputsForClusterN_r(h, info, c);
        std::vector<int64_t> ids;
        ids.reserve(sz);
        for (std::size_t k = 0; k < sz; ++k) {
            ids.push_back(static_cast<int64_t>(members[k]));
        }
        std::sort(ids.begin(), ids.end());
        clusters.push_back(ids);
    }
    GEOSClusterInfo_destroy_r(h, info);
    return {{"numClusters", numClusters}, {"assignments", assignArr}, {"clusters", clusters}};
}

struct AffineParams {
    double ax = 1.0, bx = 0.0;
    double cy = 1.0, dy = 0.0;
    double ez = 1.0, fz = 0.0;
};

int affineXY(double* x, double* y, void* userdata) {
    const auto* p = static_cast<const AffineParams*>(userdata);
    *x = p->ax * (*x) + p->bx;
    *y = p->cy * (*y) + p->dy;
    return 1;
}

int affineXYZ(double* x, double* y, double* z, void* userdata) {
    const auto* p = static_cast<const AffineParams*>(userdata);
    *x = p->ax * (*x) + p->bx;
    *y = p->cy * (*y) + p->dy;
    *z = p->ez * (*z) + p->fz;
    return 1;
}

struct TreeItem {
    std::size_t index;
    const GEOSGeometry* geom;
};

struct SimpleTreeCollect {
    const std::vector<CGeomPtr>* geoms;
    std::vector<std::size_t>* out;
};

void collectSimpleTreeQuery(void* item, void* userdata) {
    auto* ctx = static_cast<SimpleTreeCollect*>(userdata);
    const auto* geom = static_cast<const GEOSGeometry*>(item);
    for (std::size_t k = 0; k < ctx->geoms->size(); ++k) {
        if ((*ctx->geoms)[k].get() == geom) {
            ctx->out->push_back(k);
            break;
        }
    }
}

void collectTreeQuery(void* item, void* userdata) {
    auto* entry = static_cast<TreeItem*>(item);
    auto* out = static_cast<std::vector<std::size_t>*>(userdata);
    out->push_back(entry->index);
}

int treeItemDistance(const void* item1, const void* item2, double* distance, void* userdata) {
    auto* h = static_cast<GEOSContextHandle_t>(userdata);
    const auto* a = static_cast<const TreeItem*>(item1);
    const auto* b = static_cast<const TreeItem*>(item2);
    return GEOSDistance_r(h, a->geom, b->geom, distance);
}

json executeCapiOp(ContextState& ctx, const json& req) {
    std::string id = req.at("id").get<std::string>();
    std::string op = toLower(req.at("op").get<std::string>());
    const json& params = req.contains("params") && req["params"].is_object() ? req["params"] : json::object();
    std::string fmtA = req.value("formatA", "auto");
    std::string fmtB = req.value("formatB", "auto");
    bool checkValid = req.value("checkValidOutput", false);
    GEOSContextHandle_t h = ctx.handle;
    ctx.lastError.clear();

    if (op == "orientation_index") {
        int res = GEOSOrientationIndex_r(
            h,
            params.at("ax").get<double>(), params.at("ay").get<double>(),
            params.at("bx").get<double>(), params.at("by").get<double>(),
            params.at("px").get<double>(), params.at("py").get<double>());
        return {{"id", id}, {"ok", true}, {"kind", "int"}, {"value", res}};
    }
    if (op == "segment_intersection") {
        double cx = 0.0, cy = 0.0;
        int rc = GEOSSegmentIntersection_r(
            h,
            params.at("ax0").get<double>(), params.at("ay0").get<double>(),
            params.at("ax1").get<double>(), params.at("ay1").get<double>(),
            params.at("bx0").get<double>(), params.at("by0").get<double>(),
            params.at("bx1").get<double>(), params.at("by1").get<double>(),
            &cx, &cy);
        json val = {{"intersects", rc == 1}};
        if (rc == 1) {
            val["x"] = jsonNumber(cx);
            val["y"] = jsonNumber(cy);
        }
        return {{"id", id}, {"ok", true}, {"kind", "json"}, {"value", val}};
    }
    if (op == "morton_code") {
        uint32_t x = params.at("x").get<uint32_t>();
        uint32_t y = params.at("y").get<uint32_t>();
        uint32_t encoded = geos::shape::fractal::MortonCode::encode(static_cast<int>(x), static_cast<int>(y));
        auto decoded = geos::shape::fractal::MortonCode::decode(encoded);
        return {
            {"id", id},
            {"ok", true},
            {"kind", "json"},
            {"value", {{"code", encoded}, {"x", jsonNumber(decoded.x)}, {"y", jsonNumber(decoded.y)}}},
        };
    }
    if (op == "create_rectangle") {
        CGeomPtr res = wrapCGeom(h, GEOSGeom_createRectangle_r(
            h,
            params.at("xmin").get<double>(), params.at("ymin").get<double>(),
            params.at("xmax").get<double>(), params.at("ymax").get<double>()));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "relate_pattern_match") {
        char res = GEOSRelatePatternMatch_r(
            h, params.at("mat").get<std::string>().c_str(), params.at("pat").get<std::string>().c_str());
        if (res == 2) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("RelatePatternMatch failed")}};
        }
        return {{"id", id}, {"ok", true}, {"kind", "bool"}, {"value", res == 1}};
    }
    if (op == "wkt_roundtrip") {
        bool fixStructure = params.value("fixStructure", false);
        CGeomPtr g = parseCGeom(ctx, req.at("a").get<std::string>(), fmtA, fixStructure);
        if (!g) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("WKT parse failed")}};
        }
        GEOSWKTWriter* writer = GEOSWKTWriter_create_r(h);
        if (params.contains("outputDim")) GEOSWKTWriter_setOutputDimension_r(h, writer, params["outputDim"].get<int>());
        if (params.contains("old3d")) GEOSWKTWriter_setOld3D_r(h, writer, params["old3d"].get<bool>() ? 1 : 0);
        if (params.contains("roundingPrecision")) GEOSWKTWriter_setRoundingPrecision_r(h, writer, params["roundingPrecision"].get<int>());
        if (params.contains("trim")) GEOSWKTWriter_setTrim_r(h, writer, params["trim"].get<bool>() ? 1 : 0);
        char* rawWkt = GEOSWKTWriter_write_r(h, writer, g.get());
        GEOSWKTWriter_destroy_r(h, writer);
        if (!rawWkt) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("WKT write failed")}};
        }
        std::string wkt = takeCString(h, rawWkt);
        return {{"id", id}, {"ok", true}, {"kind", "string"}, {"value", wkt}};
    }
    if (op == "wkb_roundtrip") {
        bool fixStructure = params.value("fixStructure", false);
        CGeomPtr g = parseCGeom(ctx, req.at("a").get<std::string>(), fmtA, fixStructure);
        if (!g) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("WKB parse failed")}};
        }
        if (params.contains("srid")) {
            GEOSSetSRID_r(h, g.get(), params["srid"].get<int>());
        }
        GEOSWKBWriter* writer = GEOSWKBWriter_create_r(h);
        if (params.contains("byteOrder")) GEOSWKBWriter_setByteOrder_r(h, writer, params["byteOrder"].get<int>());
        if (params.contains("flavor")) GEOSWKBWriter_setFlavor_r(h, writer, params["flavor"].get<int>());
        if (params.contains("includeSrid")) GEOSWKBWriter_setIncludeSRID_r(h, writer, params["includeSrid"].get<bool>() ? 1 : 0);
        if (params.contains("outputDim")) GEOSWKBWriter_setOutputDimension_r(h, writer, params["outputDim"].get<int>());
        std::size_t size = 0;
        unsigned char* hex = GEOSWKBWriter_writeHEX_r(h, writer, g.get(), &size);
        GEOSWKBWriter_destroy_r(h, writer);
        if (!hex) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("WKB write failed")}};
        }
        std::string hexStr(reinterpret_cast<char*>(hex), size);
        GEOSFree_r(h, hex);
        CGeomPtr reread = parseCGeom(ctx, hexStr, "hexwkb", false);
        if (!reread) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("WKB re-read failed")}};
        }
        return {
            {"id", id},
            {"ok", true},
            {"kind", "json"},
            {"value", {
                {"hexwkb", hexStr},
                {"srid", GEOSGetSRID_r(h, reread.get())},
                {"hasZ", GEOSHasZ_r(h, reread.get()) == 1},
                {"hasM", GEOSHasM_r(h, reread.get()) == 1},
                {"coordDim", GEOSGeom_getCoordinateDimension_r(h, reread.get())},
                {"wkt", formatCGeom(h, reread.get(), false)},
            }},
        };
    }
    if (op == "geojson_roundtrip") {
        CGeomPtr g = parseCGeom(ctx, req.at("a").get<std::string>(), fmtA, false);
        if (!g) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("GeoJSON parse failed")}};
        }
        GEOSGeoJSONWriter* writer = GEOSGeoJSONWriter_create_r(h);
        if (params.contains("outputDim")) {
            GEOSGeoJSONWriter_setOutputDimension_r(h, writer, params["outputDim"].get<int>());
        }
        int indent = params.value("indent", -1);
        std::string gj = takeCString(h, GEOSGeoJSONWriter_writeGeometry_r(h, writer, g.get(), indent));
        GEOSGeoJSONWriter_destroy_r(h, writer);
        if (gj.empty()) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("GeoJSON write failed")}};
        }
        CGeomPtr reread = parseCGeom(ctx, gj, "geojson", false);
        if (!reread) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("GeoJSON re-read failed")}};
        }
        json val = {
            {"geojson", json::parse(gj)},
            {"wkt", formatCGeom(h, reread.get(), false)},
        };
        if (indent >= 0) {
            val["raw"] = gj;
        }
        return {{"id", id}, {"ok", true}, {"kind", "json"}, {"value", val}};
    }
    if (op == "strtree_scenario") {
        std::size_t capacity = params.value("nodeCapacity", 10);
        GEOSSTRtree* tree = GEOSSTRtree_create_r(h, capacity);
        std::vector<CGeomPtr> geoms;
        std::vector<TreeItem> items;
        const auto& inputs = req.at("geoms");
        geoms.reserve(inputs.size());
        items.reserve(inputs.size());
        for (std::size_t i = 0; i < inputs.size(); ++i) {
            CGeomPtr g = parseCGeom(ctx, inputs[i].get<std::string>(), "wkt", false);
            if (!g) {
                GEOSSTRtree_destroy_r(h, tree);
                return {{"id", id}, {"ok", false}, {"error", ctx.takeError("STRtree input parse failed")}};
            }
            geoms.push_back(std::move(g));
        }
        bool simpleNearest = params.value("useSimpleNearest", false);
        for (std::size_t i = 0; i < geoms.size(); ++i) {
            items.push_back(TreeItem{i, geoms[i].get()});
            void* payload = simpleNearest ? static_cast<void*>(geoms[i].get()) : static_cast<void*>(&items[i]);
            GEOSSTRtree_insert_r(h, tree, geoms[i].get(), payload);
        }
        GEOSSTRtree_build_r(h, tree);
        json removeResults = json::array();
        if (params.contains("removes")) {
            for (const auto& idx : params["removes"]) {
                std::size_t i = idx.get<std::size_t>();
                if (i < items.size()) {
                    void* payload = simpleNearest ? static_cast<void*>(geoms[i].get()) : static_cast<void*>(&items[i]);
                    char removed = GEOSSTRtree_remove_r(h, tree, items[i].geom, payload);
                    removeResults.push_back(removed == 1);
                } else {
                    removeResults.push_back(false);
                }
            }
        }
        json queryResults = json::array();
        if (params.contains("queries")) {
            for (const auto& q : params["queries"]) {
                CGeomPtr qg = parseCGeom(ctx, q.get<std::string>(), "wkt", false);
                std::vector<std::size_t> hits;
                if (simpleNearest) {
                    SimpleTreeCollect collector{&geoms, &hits};
                    GEOSSTRtree_query_r(h, tree, qg.get(), &collectSimpleTreeQuery, &collector);
                } else {
                    GEOSSTRtree_query_r(h, tree, qg.get(), &collectTreeQuery, &hits);
                }
                std::sort(hits.begin(), hits.end());
                queryResults.push_back(hits);
            }
        }
        json nearestResults = json::array();
        if (params.contains("nearestQueries")) {
            for (const auto& q : params["nearestQueries"]) {
                CGeomPtr qg = parseCGeom(ctx, q.get<std::string>(), "wkt", false);
                if (simpleNearest) {
                    const GEOSGeometry* found = GEOSSTRtree_nearest_r(h, tree, qg.get());
                    if (found) {
                        std::size_t foundIdx = geoms.size();
                        for (std::size_t k = 0; k < geoms.size(); ++k) {
                            if (geoms[k].get() == found) { foundIdx = k; break; }
                        }
                        nearestResults.push_back(foundIdx < geoms.size() ? json(foundIdx) : json(nullptr));
                    } else {
                        nearestResults.push_back(nullptr);
                    }
                } else {
                    TreeItem probe{std::numeric_limits<std::size_t>::max(), qg.get()};
                    const auto* found = static_cast<const TreeItem*>(
                        GEOSSTRtree_nearest_generic_r(h, tree, &probe, qg.get(), &treeItemDistance, h));
                    if (found) {
                        nearestResults.push_back(found->index);
                    } else {
                        nearestResults.push_back(nullptr);
                    }
                }
            }
        }
        std::vector<std::size_t> remaining;
        if (simpleNearest) {
            SimpleTreeCollect collector{&geoms, &remaining};
            GEOSSTRtree_iterate_r(h, tree, &collectSimpleTreeQuery, &collector);
        } else {
            GEOSSTRtree_iterate_r(h, tree, &collectTreeQuery, &remaining);
        }
        std::sort(remaining.begin(), remaining.end());
        GEOSSTRtree_destroy_r(h, tree);
        return {
            {"id", id},
            {"ok", true},
            {"kind", "json"},
            {"value", {
                {"removed", removeResults},
                {"queries", queryResults},
                {"nearest", nearestResults},
                {"remaining", remaining},
            }},
        };
    }
    if (op == "minimum_spanning_tree") {
        const auto& inputs = req.at("geoms");
        std::vector<CGeomPtr> geoms;
        std::vector<const GEOSGeometry*> rawPtrs;
        for (const auto& item : inputs) {
            CGeomPtr g = parseCGeom(ctx, item.get<std::string>(), "wkt", false);
            if (!g) {
                return {{"id", id}, {"ok", false}, {"error", ctx.takeError("MST input parse failed")}};
            }
            rawPtrs.push_back(g.get());
            geoms.push_back(std::move(g));
        }
        size_t* comps = GEOSMinimumSpanningTree_r(h, rawPtrs.data(), static_cast<unsigned int>(rawPtrs.size()));
        if (!comps) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("MinimumSpanningTree failed")}};
        }
        std::vector<std::size_t> selected;
        std::vector<std::size_t> compIds;
        double totalLength = 0.0;
        for (std::size_t i = 0; i < rawPtrs.size(); ++i) {
            compIds.push_back(comps[i]);
            if (comps[i] > 0) {
                selected.push_back(i);
                double len = 0.0;
                GEOSLength_r(h, rawPtrs[i], &len);
                totalLength += len;
            }
        }
        GEOSFree_r(h, comps);
        std::vector<std::size_t> uniqueComps;
        for (std::size_t c : compIds) {
            if (c > 0 && std::find(uniqueComps.begin(), uniqueComps.end(), c) == uniqueComps.end()) {
                uniqueComps.push_back(c);
            }
        }
        json groups = json::array();
        for (std::size_t c : uniqueComps) {
            json g = json::array();
            for (std::size_t i = 0; i < compIds.size(); ++i) {
                if (compIds[i] == c) g.push_back(i);
            }
            groups.push_back(g);
        }
        return {
            {"id", id},
            {"ok", true},
            {"kind", "json"},
            {"value", {
                {"selectedCount", selected.size()},
                {"selected", selected},
                {"componentGroups", groups},
                {"totalLength", jsonNumber(totalLength)},
            }},
        };
    }

    CGeomPtr gA = parseCGeom(ctx, req.at("a").get<std::string>(), fmtA, params.value("fixStructure", false));
    if (!gA) {
        return {{"id", id}, {"ok", false}, {"error", ctx.takeError("Geometry A parse failed")}};
    }
    if (params.contains("sridA")) {
        GEOSSetSRID_r(h, gA.get(), params["sridA"].get<int>());
    }
    CGeomPtr gB;
    if (req.contains("b") && !req["b"].is_null()) {
        gB = parseCGeom(ctx, req["b"].get<std::string>(), fmtB, params.value("fixStructure", false));
        if (!gB) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("Geometry B parse failed")}};
        }
    }

    if (op == "geom_info") {
        double area = 0.0, length = 0.0;
        GEOSArea_r(h, gA.get(), &area);
        GEOSLength_r(h, gA.get(), &length);
        double xmin = 0.0, ymin = 0.0, xmax = 0.0, ymax = 0.0;
        int hasExt = GEOSGeom_getExtent_r(h, gA.get(), &xmin, &ymin, &xmax, &ymax);
        int typeId = GEOSGeomTypeId_r(h, gA.get());
        bool isEmpty = checkTriBool(ctx, GEOSisEmpty_r(h, gA.get()), "isEmpty failed");
        json info = {
            {"typeId", typeId},
            {"typeName", takeCString(h, GEOSGeomType_r(h, gA.get()))},
            {"dim", GEOSGeom_getDimensions_r(h, gA.get())},
            {"coordDim", GEOSGeom_getCoordinateDimension_r(h, gA.get())},
            {"hasZ", GEOSHasZ_r(h, gA.get()) == 1},
            {"hasM", GEOSHasM_r(h, gA.get()) == 1},
            {"isEmpty", isEmpty},
            {"numCoords", GEOSGetNumCoordinates_r(h, gA.get())},
            {"numGeometries", GEOSGetNumGeometries_r(h, gA.get())},
            {"srid", GEOSGetSRID_r(h, gA.get())},
            {"area", jsonNumber(area)},
            {"length", jsonNumber(length)},
        };
        if (hasExt == 1 && !isEmpty) {
            info["extent"] = {jsonNumber(xmin), jsonNumber(ymin), jsonNumber(xmax), jsonNumber(ymax)};
        } else {
            info["extent"] = nullptr;
        }
        if (typeId == GEOS_LINESTRING || typeId == GEOS_LINEARRING || typeId == GEOS_MULTILINESTRING ||
            typeId == GEOS_CIRCULARSTRING || typeId == GEOS_COMPOUNDCURVE || typeId == GEOS_MULTICURVE) {
            info["isClosed"] = checkTriBool(ctx, GEOSisClosed_r(h, gA.get()), "isClosed failed");
        }
        if (typeId == GEOS_LINESTRING || typeId == GEOS_LINEARRING) {
            info["isRing"] = checkTriBool(ctx, GEOSisRing_r(h, gA.get()), "isRing failed");
            const GEOSCoordSequence* cs = GEOSGeom_getCoordSeq_r(h, gA.get());
            if (cs && GEOSGetNumCoordinates_r(h, gA.get()) >= 4 && checkTriBool(ctx, GEOSisClosed_r(h, gA.get()), "isClosed failed")) {
                char ccw = 0;
                if (GEOSCoordSeq_isCCW_r(h, cs, &ccw) == 1) {
                    info["isCcw"] = ccw == 1;
                }
            }
        }
        if (typeId == GEOS_POLYGON || typeId == GEOS_CURVEPOLYGON) {
            info["numInteriorRings"] = GEOSGetNumInteriorRings_r(h, gA.get());
        }
        return {{"id", id}, {"ok", true}, {"kind", "json"}, {"value", info}};
    }
    if (op == "envelope") {
        CGeomPtr res = wrapCGeom(h, GEOSEnvelope_r(h, gA.get()));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "normalize") {
        GEOSNormalize_r(h, gA.get());
        return makeGeomResponseC(ctx, id, gA.get(), false, checkValid);
    }
    if (op == "reverse") {
        CGeomPtr res = wrapCGeom(h, GEOSReverse_r(h, gA.get()));
        return makeGeomResponseC(ctx, id, res.get(), false, checkValid);
    }
    if (op == "orient_polygons") {
        int exteriorCW = params.value("exteriorCw", false) ? 1 : 0;
        if (GEOSOrientPolygons_r(h, gA.get(), exteriorCW) != 0) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("OrientPolygons failed")}};
        }
        return makeGeomResponseC(ctx, id, gA.get(), false, checkValid);
    }
    if (op == "extract_unique_points") {
        CGeomPtr res = wrapCGeom(h, GEOSGeom_extractUniquePoints_r(h, gA.get()));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "remove_repeated_points") {
        CGeomPtr res = wrapCGeom(h, GEOSRemoveRepeatedPoints_r(h, gA.get(), params.value("tolerance", 0.0)));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "transform_xy") {
        AffineParams ap;
        ap.ax = params.value("ax", 1.0);
        ap.bx = params.value("bx", 0.0);
        ap.cy = params.value("cy", 1.0);
        ap.dy = params.value("dy", 0.0);
        CGeomPtr res = wrapCGeom(h, GEOSGeom_transformXY_r(h, gA.get(), &affineXY, &ap));
        return makeGeomResponseC(ctx, id, res.get(), false, checkValid);
    }
    if (op == "transform_xyz") {
        AffineParams ap;
        ap.ax = params.value("ax", 1.0);
        ap.bx = params.value("bx", 0.0);
        ap.cy = params.value("cy", 1.0);
        ap.dy = params.value("dy", 0.0);
        ap.ez = params.value("ez", 1.0);
        ap.fz = params.value("fz", 0.0);
        CGeomPtr res = wrapCGeom(h, GEOSGeom_transformXYZ_r(h, gA.get(), &affineXYZ, &ap));
        return makeGeomResponseC(ctx, id, res.get(), false, checkValid);
    }
    if (op == "equals_exact") {
        bool res = checkTriBool(ctx, GEOSEqualsExact_r(h, gA.get(), gB.get(), params.value("tolerance", 0.0)), "EqualsExact failed");
        return {{"id", id}, {"ok", true}, {"kind", "bool"}, {"value", res}};
    }
    if (op == "equals_identical") {
        bool res = checkTriBool(ctx, GEOSEqualsIdentical_r(h, gA.get(), gB.get()), "EqualsIdentical failed");
        return {{"id", id}, {"ok", true}, {"kind", "bool"}, {"value", res}};
    }
    if (op == "distance_within") {
        char res = GEOSDistanceWithin_r(h, gA.get(), gB.get(), params.at("distance").get<double>());
        if (res == 2) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("DistanceWithin failed")}};
        }
        return {{"id", id}, {"ok", true}, {"kind", "bool"}, {"value", res == 1}};
    }
    if (op == "relate_matrix") {
        std::string mat = takeCString(h, GEOSRelate_r(h, gA.get(), gB.get()));
        if (mat.empty()) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("Relate failed")}};
        }
        return {{"id", id}, {"ok", true}, {"kind", "string"}, {"value", mat}};
    }
    if (op == "relate_boundary_node_rule") {
        int bnr = parseBoundaryRule(params.value("rule", "ogc"));
        std::string mat = takeCString(h, GEOSRelateBoundaryNodeRule_r(h, gA.get(), gB.get(), bnr));
        if (mat.empty()) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("RelateBoundaryNodeRule failed")}};
        }
        return {{"id", id}, {"ok", true}, {"kind", "string"}, {"value", mat}};
    }
    if (op == "prepared_suite") {
        CPrepPtr pg(GEOSPrepare_r(h, gA.get()), CPrepDeleter{h});
        if (!pg) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("Prepare failed")}};
        }
        double dist = std::numeric_limits<double>::infinity();
        if (GEOSPreparedDistance_r(h, pg.get(), gB.get(), &dist) != 1) {
            dist = std::numeric_limits<double>::infinity();
        }
        double dWithinTol = params.value("distance", 1.0);
        std::string pattern = params.value("pattern", "T********");
        GEOSCoordSequence* np = GEOSPreparedNearestPoints_r(h, pg.get(), gB.get());
        json npVal = nullptr;
        if (np) {
            double x0 = 0, y0 = 0, x1 = 0, y1 = 0;
            GEOSCoordSeq_getXY_r(h, np, 0, &x0, &y0);
            GEOSCoordSeq_getXY_r(h, np, 1, &x1, &y1);
            GEOSCoordSeq_destroy_r(h, np);
            npVal = {jsonNumber(x0), jsonNumber(y0), jsonNumber(x1), jsonNumber(y1)};
        }
        json val = {
            {"contains", checkTriBool(ctx, GEOSPreparedContains_r(h, pg.get(), gB.get()), "PreparedContains failed")},
            {"containsProperly", checkTriBool(ctx, GEOSPreparedContainsProperly_r(h, pg.get(), gB.get()), "PreparedContainsProperly failed")},
            {"coveredBy", checkTriBool(ctx, GEOSPreparedCoveredBy_r(h, pg.get(), gB.get()), "PreparedCoveredBy failed")},
            {"covers", checkTriBool(ctx, GEOSPreparedCovers_r(h, pg.get(), gB.get()), "PreparedCovers failed")},
            {"crosses", checkTriBool(ctx, GEOSPreparedCrosses_r(h, pg.get(), gB.get()), "PreparedCrosses failed")},
            {"disjoint", checkTriBool(ctx, GEOSPreparedDisjoint_r(h, pg.get(), gB.get()), "PreparedDisjoint failed")},
            {"intersects", checkTriBool(ctx, GEOSPreparedIntersects_r(h, pg.get(), gB.get()), "PreparedIntersects failed")},
            {"overlaps", checkTriBool(ctx, GEOSPreparedOverlaps_r(h, pg.get(), gB.get()), "PreparedOverlaps failed")},
            {"touches", checkTriBool(ctx, GEOSPreparedTouches_r(h, pg.get(), gB.get()), "PreparedTouches failed")},
            {"within", checkTriBool(ctx, GEOSPreparedWithin_r(h, pg.get(), gB.get()), "PreparedWithin failed")},
            {"relate", takeCString(h, GEOSPreparedRelate_r(h, pg.get(), gB.get()))},
            {"relatePattern", checkTriBool(ctx, GEOSPreparedRelatePattern_r(h, pg.get(), gB.get(), pattern.c_str()), "PreparedRelatePattern failed")},
            {"distance", jsonNumber(dist)},
            {"distanceWithin", checkTriBool(ctx, GEOSPreparedDistanceWithin_r(h, pg.get(), gB.get(), dWithinTol), "PreparedDistanceWithin failed")},
            {"nearestPoints", npVal},
        };
        if (params.contains("x") && params.contains("y")) {
            double x = params["x"].get<double>();
            double y = params["y"].get<double>();
            val["containsXY"] = checkTriBool(ctx, GEOSPreparedContainsXY_r(h, pg.get(), x, y), "PreparedContainsXY failed");
            val["intersectsXY"] = checkTriBool(ctx, GEOSPreparedIntersectsXY_r(h, pg.get(), x, y), "PreparedIntersectsXY failed");
        }
        return {{"id", id}, {"ok", true}, {"kind", "json"}, {"value", val}};
    }
    if (op == "prepared_batch") {
        CPrepPtr pg(GEOSPrepare_r(h, gA.get()), CPrepDeleter{h});
        if (!pg) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("Prepare failed")}};
        }
        json intersectsArr = json::array();
        json containsArr = json::array();
        json coversArr = json::array();
        json disjointArr = json::array();
        if (params.contains("queries")) {
            for (const auto& qRaw : params["queries"]) {
                CGeomPtr qg = parseCGeom(ctx, qRaw.get<std::string>(), "wkt", false);
                if (!qg) {
                    return {{"id", id}, {"ok", false}, {"error", ctx.takeError("prepared_batch query parse failed")}};
                }
                intersectsArr.push_back(checkTriBool(ctx, GEOSPreparedIntersects_r(h, pg.get(), qg.get()), "PreparedIntersects failed"));
                containsArr.push_back(checkTriBool(ctx, GEOSPreparedContains_r(h, pg.get(), qg.get()), "PreparedContains failed"));
                coversArr.push_back(checkTriBool(ctx, GEOSPreparedCovers_r(h, pg.get(), qg.get()), "PreparedCovers failed"));
                disjointArr.push_back(checkTriBool(ctx, GEOSPreparedDisjoint_r(h, pg.get(), qg.get()), "PreparedDisjoint failed"));
            }
        }
        json val = {
            {"intersects", intersectsArr},
            {"contains", containsArr},
            {"covers", coversArr},
            {"disjoint", disjointArr},
        };
        if (params.contains("xyQueries")) {
            json containsXy = json::array();
            json intersectsXy = json::array();
            for (const auto& pair : params["xyQueries"]) {
                double x = pair.at(0).get<double>();
                double y = pair.at(1).get<double>();
                containsXy.push_back(checkTriBool(ctx, GEOSPreparedContainsXY_r(h, pg.get(), x, y), "PreparedContainsXY failed"));
                intersectsXy.push_back(checkTriBool(ctx, GEOSPreparedIntersectsXY_r(h, pg.get(), x, y), "PreparedIntersectsXY failed"));
            }
            val["containsXY"] = containsXy;
            val["intersectsXY"] = intersectsXy;
        }
        return {{"id", id}, {"ok", true}, {"kind", "json"}, {"value", val}};
    }
    if (op == "intersection_prec") {
        CGeomPtr res = wrapCGeom(h, GEOSIntersectionPrec_r(h, gA.get(), gB.get(), params.at("gridSize").get<double>()));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "union_prec") {
        CGeomPtr res = wrapCGeom(h, GEOSUnionPrec_r(h, gA.get(), gB.get(), params.at("gridSize").get<double>()));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "unary_union_prec") {
        CGeomPtr res = wrapCGeom(h, GEOSUnaryUnionPrec_r(h, gA.get(), params.at("gridSize").get<double>()));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "difference_prec") {
        CGeomPtr res = wrapCGeom(h, GEOSDifferencePrec_r(h, gA.get(), gB.get(), params.at("gridSize").get<double>()));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "symdifference_prec") {
        CGeomPtr res = wrapCGeom(h, GEOSSymDifferencePrec_r(h, gA.get(), gB.get(), params.at("gridSize").get<double>()));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "union_cascaded") {
        CGeomPtr res = wrapCGeom(h, GEOSUnionCascaded_r(h, gA.get()));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "disjoint_subset_union") {
        CGeomPtr res = wrapCGeom(h, GEOSDisjointSubsetUnion_r(h, gA.get()));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "set_precision") {
        int flags = GEOS_PREC_VALID_OUTPUT;
        std::string mode = params.value("flags", "valid_output");
        if (mode == "no_topo") flags = GEOS_PREC_NO_TOPO;
        else if (mode == "keep_collapsed") flags = GEOS_PREC_KEEP_COLLAPSED;
        CGeomPtr res = wrapCGeom(h, GEOSGeom_setPrecision_r(h, gA.get(), params.at("gridSize").get<double>(), flags));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid && mode == "valid_output");
    }
    if (op == "geom_get_precision") {
        CGeomPtr reduced = wrapCGeom(h, GEOSGeom_setPrecision_r(h, gA.get(), params.at("gridSize").get<double>(), GEOS_PREC_VALID_OUTPUT));
        if (!reduced) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("setPrecision failed")}};
        }
        return {{"id", id}, {"ok", true}, {"kind", "number"}, {"value", jsonNumber(GEOSGeom_getPrecision_r(h, reduced.get()))}};
    }
    if (op == "snap") {
        CGeomPtr res = wrapCGeom(h, GEOSSnap_r(h, gA.get(), gB.get(), params.at("tolerance").get<double>()));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "node") {
        CGeomPtr res = wrapCGeom(h, GEOSNode_r(h, gA.get()));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "clip_by_rect") {
        CGeomPtr res = wrapCGeom(h, GEOSClipByRect_r(
            h, gA.get(),
            params.at("xmin").get<double>(), params.at("ymin").get<double>(),
            params.at("xmax").get<double>(), params.at("ymax").get<double>()));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "subdivide_by_grid") {
        CGeomPtr res = wrapCGeom(h, GEOSSubdivideByGrid_r(
            h, gA.get(),
            params.at("xmin").get<double>(), params.at("ymin").get<double>(),
            params.at("xmax").get<double>(), params.at("ymax").get<double>(),
            params.at("nx").get<unsigned>(), params.at("ny").get<unsigned>(),
            params.value("includeExterior", false) ? 1 : 0));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "grid_intersection_fractions") {
        unsigned nx = params.at("nx").get<unsigned>();
        unsigned ny = params.at("ny").get<unsigned>();
        std::vector<float> buf(static_cast<std::size_t>(nx) * ny, 0.0f);
        int rc = GEOSGridIntersectionFractions_r(
            h, gA.get(),
            params.at("xmin").get<double>(), params.at("ymin").get<double>(),
            params.at("xmax").get<double>(), params.at("ymax").get<double>(),
            nx, ny, buf.data());
        if (rc != 1) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("GridIntersectionFractions failed")}};
        }
        json vals = json::array();
        for (float f : buf) vals.push_back(jsonNumber(static_cast<double>(f)));
        return {{"id", id}, {"ok", true}, {"kind", "number_array"}, {"value", vals}};
    }
    if (op == "shared_paths") {
        CGeomPtr res = wrapCGeom(h, GEOSSharedPaths_r(h, gA.get(), gB.get()));
        return makeGeomResponseC(ctx, id, res.get(), false, false);
    }
    if (op == "line_merge_directed") {
        CGeomPtr res = wrapCGeom(h, GEOSLineMergeDirected_r(h, gA.get()));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "polygonize_capi") {
        const GEOSGeometry* arr[1] = {gA.get()};
        CGeomPtr res = wrapCGeom(h, GEOSPolygonize_r(h, arr, 1));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "polygonizer_get_cut_edges") {
        const GEOSGeometry* arr[1] = {gA.get()};
        CGeomPtr res = wrapCGeom(h, GEOSPolygonizer_getCutEdges_r(h, arr, 1));
        return makeGeomResponseC(ctx, id, res.get(), true, false);
    }
    if (op == "polygonize_valid") {
        const GEOSGeometry* arr[1] = {gA.get()};
        CGeomPtr res = wrapCGeom(h, GEOSPolygonize_valid_r(h, arr, 1));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "polygonize_full") {
        GEOSGeometry* cuts = nullptr;
        GEOSGeometry* dangles = nullptr;
        GEOSGeometry* invalidRings = nullptr;
        CGeomPtr polys = wrapCGeom(h, GEOSPolygonize_full_r(h, gA.get(), &cuts, &dangles, &invalidRings));
        CGeomPtr cutsPtr = wrapCGeom(h, cuts);
        CGeomPtr danglesPtr = wrapCGeom(h, dangles);
        CGeomPtr invalidPtr = wrapCGeom(h, invalidRings);
        if (!polys) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("Polygonize_full failed")}};
        }
        return {
            {"id", id},
            {"ok", true},
            {"kind", "json"},
            {"value", {
                {"polygons", formatCGeom(h, polys.get(), true)},
                {"cuts", cutsPtr ? formatCGeom(h, cutsPtr.get(), true) : ""},
                {"dangles", danglesPtr ? formatCGeom(h, danglesPtr.get(), true) : ""},
                {"invalidRings", invalidPtr ? formatCGeom(h, invalidPtr.get(), true) : ""},
            }},
        };
    }
    if (op == "buffer_params") {
        GEOSBufferParams* bp = GEOSBufferParams_create_r(h);
        if (params.contains("capStyle")) GEOSBufferParams_setEndCapStyle_r(h, bp, parseCapStyle(params["capStyle"].get<std::string>()));
        if (params.contains("joinStyle")) GEOSBufferParams_setJoinStyle_r(h, bp, parseJoinStyle(params["joinStyle"].get<std::string>()));
        if (params.contains("mitreLimit")) GEOSBufferParams_setMitreLimit_r(h, bp, params["mitreLimit"].get<double>());
        if (params.contains("quadrantSegments")) GEOSBufferParams_setQuadrantSegments_r(h, bp, params["quadrantSegments"].get<int>());
        if (params.contains("singleSided")) GEOSBufferParams_setSingleSided_r(h, bp, params["singleSided"].get<bool>() ? 1 : 0);
        CGeomPtr res = wrapCGeom(h, GEOSBufferWithParams_r(h, gA.get(), bp, params.at("distance").get<double>()));
        GEOSBufferParams_destroy_r(h, bp);
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "offset_curve") {
        CGeomPtr res = wrapCGeom(h, GEOSOffsetCurve_r(
            h, gA.get(),
            params.at("width").get<double>(),
            params.value("quadrantSegments", 8),
            parseJoinStyle(params.value("joinStyle", "round")),
            params.value("mitreLimit", 5.0)));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "curve_to_line") {
        GEOSCurveToLineParams* cp = GEOSCurveToLineParams_create();
        if (params.contains("maxStepDegrees")) GEOSCurveToLineParams_setMaxStepDegrees_r(h, cp, params["maxStepDegrees"].get<double>());
        if (params.contains("maxDeviation")) GEOSCurveToLineParams_setMaxDeviation_r(h, cp, params["maxDeviation"].get<double>());
        CGeomPtr res = wrapCGeom(h, GEOSCurveToLine_r(h, gA.get(), cp));
        GEOSCurveToLineParams_destroy(cp);
        return makeGeomResponseC(ctx, id, res.get(), false, checkValid);
    }
    if (op == "line_to_curve") {
        GEOSLineToCurveParams* lp = GEOSLineToCurveParams_create();
        if (params.contains("radiusTolerance")) GEOSLineToCurveParams_setRadiusTolerance_r(h, lp, params["radiusTolerance"].get<double>());
        if (params.contains("maxStepDegrees")) GEOSLineToCurveParams_setMaxStepDegrees_r(h, lp, params["maxStepDegrees"].get<double>());
        if (params.contains("maxAngleDifference")) GEOSLineToCurveParams_setMaxAngleDifferenceDegrees_r(h, lp, params["maxAngleDifference"].get<double>());
        CGeomPtr res = wrapCGeom(h, GEOSLineToCurve_r(h, gA.get(), lp));
        GEOSLineToCurveParams_destroy(lp);
        return makeGeomResponseC(ctx, id, res.get(), false, false);
    }
    if (op == "distance_indexed") {
        double d = 0.0;
        if (GEOSDistanceIndexed_r(h, gA.get(), gB.get(), &d) != 1) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("DistanceIndexed failed")}};
        }
        return {{"id", id}, {"ok", true}, {"kind", "number"}, {"value", jsonNumber(d)}};
    }
    if (op == "nearest_points") {
        GEOSCoordSequence* cs = GEOSNearestPoints_r(h, gA.get(), gB.get());
        if (!cs) {
            return {{"id", id}, {"ok", true}, {"kind", "json"}, {"value", nullptr}};
        }
        double x0 = 0, y0 = 0, x1 = 0, y1 = 0;
        GEOSCoordSeq_getXY_r(h, cs, 0, &x0, &y0);
        GEOSCoordSeq_getXY_r(h, cs, 1, &x1, &y1);
        GEOSCoordSeq_destroy_r(h, cs);
        return {{"id", id}, {"ok", true}, {"kind", "number_array"}, {"value", {jsonNumber(x0), jsonNumber(y0), jsonNumber(x1), jsonNumber(y1)}}};
    }
    if (op == "hausdorff_distance") {
        double d = 0.0;
        if (GEOSHausdorffDistance_r(h, gA.get(), gB.get(), &d) != 1) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("HausdorffDistance failed")}};
        }
        return {{"id", id}, {"ok", true}, {"kind", "number"}, {"value", jsonNumber(d)}};
    }
    if (op == "hausdorff_distance_densify") {
        double d = 0.0;
        if (GEOSHausdorffDistanceDensify_r(h, gA.get(), gB.get(), params.at("densifyFrac").get<double>(), &d) != 1) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("HausdorffDistanceDensify failed")}};
        }
        return {{"id", id}, {"ok", true}, {"kind", "number"}, {"value", jsonNumber(d)}};
    }
    if (op == "hausdorff_distance_with_points") {
        double d = 0.0, p1x = 0.0, p1y = 0.0, p2x = 0.0, p2y = 0.0;
        if (GEOSHausdorffDistanceWithPoints_r(h, gA.get(), gB.get(), &d, &p1x, &p1y, &p2x, &p2y) != 1) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("HausdorffDistanceWithPoints failed")}};
        }
        return {{"id", id}, {"ok", true}, {"kind", "json"}, {"value", {
            {"distance", jsonNumber(d)},
            {"p1", {jsonNumber(p1x), jsonNumber(p1y)}},
            {"p2", {jsonNumber(p2x), jsonNumber(p2y)}},
        }}};
    }
    if (op == "hausdorff_distance_densify_with_points") {
        double d = 0.0, p1x = 0.0, p1y = 0.0, p2x = 0.0, p2y = 0.0;
        if (GEOSHausdorffDistanceDensifyWithPoints_r(
                h, gA.get(), gB.get(), params.at("densifyFrac").get<double>(), &d, &p1x, &p1y, &p2x, &p2y) != 1) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("HausdorffDistanceDensifyWithPoints failed")}};
        }
        return {{"id", id}, {"ok", true}, {"kind", "json"}, {"value", {
            {"distance", jsonNumber(d)},
            {"p1", {jsonNumber(p1x), jsonNumber(p1y)}},
            {"p2", {jsonNumber(p2x), jsonNumber(p2y)}},
        }}};
    }
    if (op == "frechet_distance") {
        double d = 0.0;
        if (GEOSFrechetDistance_r(h, gA.get(), gB.get(), &d) != 1) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("FrechetDistance failed")}};
        }
        return {{"id", id}, {"ok", true}, {"kind", "number"}, {"value", jsonNumber(d)}};
    }
    if (op == "frechet_distance_densify") {
        double d = 0.0;
        if (GEOSFrechetDistanceDensify_r(h, gA.get(), gB.get(), params.at("densifyFrac").get<double>(), &d) != 1) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("FrechetDistanceDensify failed")}};
        }
        return {{"id", id}, {"ok", true}, {"kind", "number"}, {"value", jsonNumber(d)}};
    }
    if (op == "project") {
        double d = GEOSProject_r(h, gA.get(), gB.get());
        if (d < 0.0 || std::isnan(d)) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("Project failed")}};
        }
        return {{"id", id}, {"ok", true}, {"kind", "number"}, {"value", jsonNumber(d)}};
    }
    if (op == "project_normalized") {
        double d = GEOSProjectNormalized_r(h, gA.get(), gB.get());
        if (d < 0.0 || std::isnan(d)) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("ProjectNormalized failed")}};
        }
        return {{"id", id}, {"ok", true}, {"kind", "number"}, {"value", jsonNumber(d)}};
    }
    if (op == "interpolate") {
        CGeomPtr res = wrapCGeom(h, GEOSInterpolate_r(h, gA.get(), params.at("distance").get<double>()));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "interpolate_normalized") {
        CGeomPtr res = wrapCGeom(h, GEOSInterpolateNormalized_r(h, gA.get(), params.at("fraction").get<double>()));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "line_substring") {
        CGeomPtr res = wrapCGeom(h, GEOSLineSubstring_r(
            h, gA.get(), params.at("startFraction").get<double>(), params.at("endFraction").get<double>()));
        return makeGeomResponseC(ctx, id, res.get(), false, checkValid);
    }
    if (op == "is_valid_reason") {
        std::string reason = takeCString(h, GEOSisValidReason_r(h, gA.get()));
        return {{"id", id}, {"ok", true}, {"kind", "string"}, {"value", reason}};
    }
    if (op == "is_valid_detail") {
        int flags = params.value("allowSelfTouchingRingFormingHole", false)
            ? GEOSVALID_ALLOW_SELFTOUCHING_RING_FORMING_HOLE : 0;
        char* reason = nullptr;
        GEOSGeometry* location = nullptr;
        bool isValid = checkTriBool(ctx, GEOSisValidDetail_r(h, gA.get(), flags, &reason, &location), "isValidDetail failed");
        std::string reasonStr = takeCString(h, reason);
        CGeomPtr locPtr = wrapCGeom(h, location);
        return {{"id", id}, {"ok", true}, {"kind", "json"}, {"value", {
            {"valid", isValid},
            {"reason", reasonStr},
            {"location", locPtr ? formatCGeom(h, locPtr.get(), false) : ""},
        }}};
    }
    if (op == "is_simple_detail") {
        int findAll = params.value("findAllLocations", true) ? 1 : 0;
        GEOSGeometry* loc = nullptr;
        bool isSimple = checkTriBool(ctx, GEOSisSimpleDetail_r(h, gA.get(), findAll, &loc), "isSimpleDetail failed");
        CGeomPtr locPtr = wrapCGeom(h, loc);
        return {{"id", id}, {"ok", true}, {"kind", "json"}, {"value", {
            {"simple", isSimple},
            {"location", locPtr ? formatCGeom(h, locPtr.get(), true) : ""},
        }}};
    }
    if (op == "make_valid_params") {
        GEOSMakeValidParams* mp = GEOSMakeValidParams_create_r(h);
        std::string method = params.value("method", "linework");
        GEOSMakeValidParams_setMethod_r(h, mp,
            method == "structure" ? GEOS_MAKE_VALID_STRUCTURE : GEOS_MAKE_VALID_LINEWORK);
        GEOSMakeValidParams_setKeepCollapsed_r(h, mp, params.value("keepCollapsed", false) ? 1 : 0);
        CGeomPtr res = wrapCGeom(h, GEOSMakeValidWithParams_r(h, gA.get(), mp));
        GEOSMakeValidParams_destroy_r(h, mp);
        return makeGeomResponseC(ctx, id, res.get(), true, true);
    }
    if (op == "concave_hull") {
        CGeomPtr res = wrapCGeom(h, GEOSConcaveHull_r(
            h, gA.get(), params.at("ratio").get<double>(), params.value("allowHoles", false) ? 1u : 0u));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "concave_hull_by_length") {
        CGeomPtr res = wrapCGeom(h, GEOSConcaveHullByLength_r(
            h, gA.get(), params.at("length").get<double>(), params.value("allowHoles", false) ? 1u : 0u));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "concave_hull_of_polygons") {
        CGeomPtr res = wrapCGeom(h, GEOSConcaveHullOfPolygons_r(
            h, gA.get(),
            params.at("lengthRatio").get<double>(),
            params.value("isTight", false) ? 1u : 0u,
            params.value("isHolesAllowed", false) ? 1u : 0u));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "polygon_hull_simplify") {
        unsigned mode = params.value("mode", "vertex_ratio") == "area_ratio"
            ? GEOSHULL_PARAM_AREA_RATIO : GEOSHULL_PARAM_VERTEX_RATIO;
        CGeomPtr res = wrapCGeom(h, GEOSPolygonHullSimplifyMode_r(
            h, gA.get(), params.value("isOuter", true) ? 1u : 0u, mode, params.at("param").get<double>()));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "minimum_rotated_rectangle") {
        CGeomPtr res = wrapCGeom(h, GEOSMinimumRotatedRectangle_r(h, gA.get()));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "minimum_bounding_circle") {
        double radius = 0.0;
        GEOSGeometry* center = nullptr;
        CGeomPtr res = wrapCGeom(h, GEOSMinimumBoundingCircle_r(h, gA.get(), &radius, &center));
        CGeomPtr centerPtr = wrapCGeom(h, center);
        if (!res) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("MinimumBoundingCircle failed")}};
        }
        return {{"id", id}, {"ok", true}, {"kind", "json"}, {"value", {
            {"radius", jsonNumber(radius)},
            {"center", centerPtr ? formatCGeom(h, centerPtr.get(), false) : ""},
            {"circle", formatCGeom(h, res.get(), true)},
        }}};
    }
    if (op == "minimum_width") {
        CGeomPtr res = wrapCGeom(h, GEOSMinimumWidth_r(h, gA.get()));
        return makeGeomResponseC(ctx, id, res.get(), true, false);
    }
    if (op == "maximum_inscribed_circle") {
        CGeomPtr res = wrapCGeom(h, GEOSMaximumInscribedCircle_r(h, gA.get(), params.at("tolerance").get<double>()));
        return makeGeomResponseC(ctx, id, res.get(), false, false);
    }
    if (op == "largest_empty_circle") {
        CGeomPtr res = wrapCGeom(h, GEOSLargestEmptyCircle_r(
            h, gA.get(), gB ? gB.get() : nullptr, params.at("tolerance").get<double>()));
        return makeGeomResponseC(ctx, id, res.get(), false, false);
    }
    if (op == "hilbert_code") {
        unsigned int code = 0;
        if (GEOSHilbertCode_r(h, gA.get(), gB.get(), params.value("level", 16u), &code) != 1) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("HilbertCode failed")}};
        }
        return {{"id", id}, {"ok", true}, {"kind", "int"}, {"value", code}};
    }
    if (op == "delaunay_triangulation") {
        CGeomPtr res = wrapCGeom(h, GEOSDelaunayTriangulation_r(
            h, gA.get(), params.value("tolerance", 0.0), params.value("onlyEdges", false) ? 1 : 0));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "constrained_delaunay_triangulation") {
        CGeomPtr res = wrapCGeom(h, GEOSConstrainedDelaunayTriangulation_r(h, gA.get()));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "voronoi_diagram") {
        int flags = 0;
        if (params.value("onlyEdges", false)) flags |= GEOS_VORONOI_ONLY_EDGES;
        if (params.value("preserveOrder", false)) flags |= GEOS_VORONOI_PRESERVE_ORDER;
        CGeomPtr res = wrapCGeom(h, GEOSVoronoiDiagram_r(
            h, gA.get(), gB ? gB.get() : nullptr, params.value("tolerance", 0.0), flags));
        return makeGeomResponseC(ctx, id, res.get(), !params.value("preserveOrder", false), checkValid);
    }
    if (op == "coverage_is_valid") {
        GEOSGeometry* invalidEdges = nullptr;
        int rc = GEOSCoverageIsValid_r(h, gA.get(), params.value("gapWidth", 0.0), &invalidEdges);
        CGeomPtr edgesPtr = wrapCGeom(h, invalidEdges);
        if (rc == 2) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("CoverageIsValid failed")}};
        }
        return {{"id", id}, {"ok", true}, {"kind", "json"}, {"value", {
            {"valid", rc == 1},
            {"invalidEdges", edgesPtr ? formatCGeom(h, edgesPtr.get(), false) : ""},
        }}};
    }
    if (op == "coverage_union") {
        CGeomPtr res = wrapCGeom(h, GEOSCoverageUnion_r(h, gA.get()));
        return makeGeomResponseC(ctx, id, res.get(), true, checkValid);
    }
    if (op == "coverage_simplify_vw") {
        CGeomPtr res = wrapCGeom(h, GEOSCoverageSimplifyVW_r(
            h, gA.get(), params.at("tolerance").get<double>(), params.value("preserveBoundary", false) ? 1 : 0));
        return makeGeomResponseC(ctx, id, res.get(), false, checkValid);
    }
    if (op == "coverage_edges") {
        int edgeType = params.value("edgeType", 0);
        CGeomPtr res = wrapCGeom(h, GEOSCoverageEdges_r(h, gA.get(), edgeType));
        return makeGeomResponseC(ctx, id, res.get(), true, false);
    }
    if (op == "coverage_clean") {
        GEOSCoverageCleanParams* cp = GEOSCoverageCleanParams_create_r(h);
        if (params.contains("snappingDistance")) {
            GEOSCoverageCleanParams_setSnappingDistance_r(h, cp, params["snappingDistance"].get<double>());
        }
        if (params.contains("gapMaximumWidth")) {
            GEOSCoverageCleanParams_setGapMaximumWidth_r(h, cp, params["gapMaximumWidth"].get<double>());
        }
        if (params.contains("overlapMergeStrategy")) {
            GEOSCoverageCleanParams_setOverlapMergeStrategy_r(
                h, cp, parseOverlapMerge(params["overlapMergeStrategy"].get<std::string>()));
        }
        CGeomPtr res = wrapCGeom(h, GEOSCoverageCleanWithParams_r(h, gA.get(), cp));
        GEOSCoverageCleanParams_destroy_r(h, cp);
        return makeGeomResponseC(ctx, id, res.get(), false, checkValid);
    }
    if (op == "cluster_dbscan") {
        GEOSClusterInfo* info = GEOSClusterDBSCAN_r(
            h, gA.get(), params.at("eps").get<double>(), params.at("minPoints").get<unsigned>());
        if (!info) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("ClusterDBSCAN failed")}};
        }
        std::size_t n = static_cast<std::size_t>(GEOSGetNumGeometries_r(h, gA.get()));
        return {{"id", id}, {"ok", true}, {"kind", "json"}, {"value", clusterInfoToJson(h, info, n)}};
    }
    if (op == "cluster_geometry_intersects") {
        GEOSClusterInfo* info = GEOSClusterGeometryIntersects_r(h, gA.get());
        if (!info) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("ClusterGeometryIntersects failed")}};
        }
        std::size_t n = static_cast<std::size_t>(GEOSGetNumGeometries_r(h, gA.get()));
        return {{"id", id}, {"ok", true}, {"kind", "json"}, {"value", clusterInfoToJson(h, info, n)}};
    }
    if (op == "cluster_geometry_distance") {
        GEOSClusterInfo* info = GEOSClusterGeometryDistance_r(h, gA.get(), params.at("tolerance").get<double>());
        if (!info) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("ClusterGeometryDistance failed")}};
        }
        std::size_t n = static_cast<std::size_t>(GEOSGetNumGeometries_r(h, gA.get()));
        return {{"id", id}, {"ok", true}, {"kind", "json"}, {"value", clusterInfoToJson(h, info, n)}};
    }
    if (op == "cluster_envelope_intersects") {
        GEOSClusterInfo* info = GEOSClusterEnvelopeIntersects_r(h, gA.get());
        if (!info) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("ClusterEnvelopeIntersects failed")}};
        }
        std::size_t n = static_cast<std::size_t>(GEOSGetNumGeometries_r(h, gA.get()));
        return {{"id", id}, {"ok", true}, {"kind", "json"}, {"value", clusterInfoToJson(h, info, n)}};
    }
    if (op == "cluster_envelope_distance") {
        GEOSClusterInfo* info = GEOSClusterEnvelopeDistance_r(h, gA.get(), params.at("tolerance").get<double>());
        if (!info) {
            return {{"id", id}, {"ok", false}, {"error", ctx.takeError("ClusterEnvelopeDistance failed")}};
        }
        std::size_t n = static_cast<std::size_t>(GEOSGetNumGeometries_r(h, gA.get()));
        return {{"id", id}, {"ok", true}, {"kind", "json"}, {"value", clusterInfoToJson(h, info, n)}};
    }

    return {{"id", id}, {"ok", false}, {"error", "Unknown C-API op: " + op}};
}

json executeLine(ContextState& ctx, const std::string& rawLine) {
    json req;
    try {
        req = json::parse(rawLine);
    } catch (const std::exception& ex) {
        return {{"id", ""}, {"ok", false}, {"error", std::string("Invalid JSON request: ") + ex.what()}};
    }
    std::string id = req.value("id", "");
    try {
        std::string op = toLower(req.at("op").get<std::string>());
        if (isXmlOp(op)) {
            return executeXmlOp(req);
        }
        return executeCapiOp(ctx, req);
    } catch (const std::exception& ex) {
        return {{"id", id}, {"ok", false}, {"error", ex.what()}};
    } catch (...) {
        return {{"id", id}, {"ok", false}, {"error", "Unknown exception"}};
    }
}

}

int main(int argc, char* argv[]) {
    std::size_t threads = 1;
    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "--version") {
            std::cout << PROTOCOL_VERSION << "\n";
            return 0;
        }
        if (arg == "--threads" && i + 1 < argc) {
            threads = static_cast<std::size_t>(std::max(1, std::atoi(argv[++i])));
            continue;
        }
        std::cerr << "Unknown argument: " << arg << "\n";
        return 2;
    }

    std::ios::sync_with_stdio(false);
    std::cin.tie(nullptr);

    if (threads <= 1) {
        ContextState ctx;
        std::string line;
        while (std::getline(std::cin, line)) {
            std::string trimmed = trim(line);
            if (trimmed.empty()) continue;
            std::cout << executeLine(ctx, trimmed).dump() << "\n";
        }
        return 0;
    }

    std::vector<std::string> lines;
    std::string line;
    while (std::getline(std::cin, line)) {
        std::string trimmed = trim(line);
        if (!trimmed.empty()) {
            lines.push_back(std::move(trimmed));
        }
    }

    std::vector<std::string> outputs(lines.size());
    std::atomic<std::size_t> cursor{0};
    std::vector<std::thread> workers;
    workers.reserve(threads);
    for (std::size_t t = 0; t < threads; ++t) {
        workers.emplace_back([&]() {
            ContextState ctx;
            for (;;) {
                std::size_t index = cursor.fetch_add(1, std::memory_order_relaxed);
                if (index >= lines.size()) break;
                outputs[index] = executeLine(ctx, lines[index]).dump();
            }
        });
    }
    for (auto& w : workers) {
        w.join();
    }
    for (const auto& out : outputs) {
        std::cout << out << "\n";
    }
    return 0;
}
