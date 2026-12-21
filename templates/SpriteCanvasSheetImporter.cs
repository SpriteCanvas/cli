// SpriteCanvas sprite sheet importer for the Unity Editor (Unity 2022.2+ & Unity 6000.x).
// Self-contained: copy this single file into any project's Assets/Editor/ folder (or run `spritecanvas init unity`).
// Turns SpriteCanvas animation exports (PNG atlas + TexturePacker JSON Hash) into sliced sprites and
// AnimationClips while preserving PNG GUIDs, sub-sprite local fileIDs (non-zero & unique for new slices),
// user-added curves, and AnimationEvents. Only uses built-in UnityEditor / UnityEngine / .NET APIs.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using UnityEditor;
using UnityEngine;

namespace SpriteCanvas.Editor
{
    public static class SpriteCanvasSheetImporter
    {
        const string MenuPath = "Assets/SpriteCanvas/Import Sprite Sheet JSON";
        const string BatchMenuPath = "Assets/SpriteCanvas/Import All Generated Sheets";
        const string ClipOwnershipPrefixV3 = "spritecanvas:v3:sig=";
        const string ClipOwnershipPrefixV2 = "spritecanvas:v2:sig=";
        const string AtlasOwnershipPrefix = "spritecanvas:v2:atlas=";

        /// <summary>Parsed frame, in the JSON's top-left coordinate system.</summary>
        internal sealed class FrameInfo
        {
            public string Name;
            public int X, Y, W, H;
            public int SssX, SssY;
            public int SrcW, SrcH;
            public float PivotX, PivotY;
            public int DurationMs;
        }

        /// <summary>One clip to write: an "animations" entry and its frames in play order.</summary>
        internal sealed class ClipInfo
        {
            public string Key;      // "animations" key, null when the JSON has none
            public string FileName; // clip asset name without ".anim"
            public List<FrameInfo> Frames = new List<FrameInfo>();
        }

        internal sealed class SheetInfo
        {
            public string Image;
            public int TexW, TexH;
            public bool Loop;
            public FilterMode FilterMode = FilterMode.Point;
            public bool SpriteCanvasGenerated;
            public string CharacterId;
            public List<FrameInfo> Frames = new List<FrameInfo>(); // atlas frames, sorted by name
            public List<ClipInfo> Clips = new List<ClipInfo>();    // main clip first
            public List<FrameInfo> Order { get { return Clips[0].Frames; } } // main clip order
        }

        public sealed class SpriteIdEntry
        {
            public string Name;
            public string Guid;
            public long LocalFileId;
        }

        public sealed class ImportSheetResult
        {
            public string JsonPath;
            public string TexturePath;
            public string TextureGuid;
            public FilterMode FilterMode;
            public List<string> AllClips = new List<string>();
            public List<string> WrittenClips = new List<string>();
            public List<string> SkippedManualClips = new List<string>();
            public List<SpriteIdEntry> Sprites = new List<SpriteIdEntry>();
        }

        public sealed class BatchImportResult
        {
            public string RootDir;
            public List<ImportSheetResult> Sheets = new List<ImportSheetResult>();
            public List<string> Errors = new List<string>();
        }

        [MenuItem(MenuPath, true)]
        static bool ValidateMenu()
        {
            var path = SelectedJsonPath();
            if (path == null) return false;
            return IsImportableSheetJson(path);
        }

        [MenuItem(MenuPath)]
        static void ImportSelected()
        {
            var path = SelectedJsonPath();
            if (path == null) return;
            try
            {
                var res = ImportSheet(path);
                var pingPath = res.AllClips.Count > 0 ? res.AllClips[0] : null;
                if (!string.IsNullOrEmpty(pingPath))
                {
                    var clip = AssetDatabase.LoadAssetAtPath<AnimationClip>(pingPath);
                    if (clip != null) EditorGUIUtility.PingObject(clip);
                }
                Debug.Log("[SpriteCanvas] Imported " + path
                    + " -> written: [" + string.Join(", ", res.WrittenClips.ToArray()) + "]"
                    + (res.SkippedManualClips.Count > 0 ? ", skipped (manual edits preserved): [" + string.Join(", ", res.SkippedManualClips.ToArray()) + "]" : ""));
            }
            catch (Exception e)
            {
                Debug.LogError("[SpriteCanvas] Import failed for " + path + ": " + e.Message);
            }
        }

        [MenuItem(BatchMenuPath)]
        static void ImportAllGeneratedMenu()
        {
            var rootDir = SelectedFolderOrDefault("Assets/Sprites");
            try
            {
                var batch = ImportDirectory(rootDir);
                Debug.Log("[SpriteCanvas] Batch imported " + batch.Sheets.Count + " sheet(s) under " + rootDir
                    + (batch.Errors.Count > 0 ? " with " + batch.Errors.Count + " error(s)." : "."));
                foreach (var err in batch.Errors) Debug.LogError("[SpriteCanvas] " + err);
            }
            catch (Exception e)
            {
                Debug.LogError("[SpriteCanvas] Batch import failed under " + rootDir + ": " + e.Message);
            }
        }

        /// <summary>
        /// Headless CLI entry point for Unity `-batchmode -quit -nographics -executeMethod SpriteCanvas.Editor.SpriteCanvasSheetImporter.BatchImport`.
        /// Flags: `-spritecanvasDir Assets/...` `-spritecanvasPpu 100` `-spritecanvasForce` `-spritecanvasReport path/to/report.json`.
        /// </summary>
        public static void BatchImport()
        {
            var args = Environment.GetCommandLineArgs();
            var rootDir = GetArgValue(args, "-spritecanvasDir") ?? "Assets/Sprites";
            var ppuRaw = GetArgValue(args, "-spritecanvasPpu");
            var reportPath = GetArgValue(args, "-spritecanvasReport");
            var force = HasArgFlag(args, "-spritecanvasForce");
            float ppu = 100f;
            if (!string.IsNullOrEmpty(ppuRaw))
            {
                float parsed;
                if (!float.TryParse(ppuRaw, NumberStyles.Float, CultureInfo.InvariantCulture, out parsed) || !(parsed > 0f))
                {
                    Debug.LogError("[SpriteCanvas] Invalid -spritecanvasPpu value: " + ppuRaw);
                    EditorApplication.Exit(1);
                    return;
                }
                ppu = parsed;
            }

            try
            {
                AssetDatabase.Refresh(ImportAssetOptions.ForceSynchronousImport);
                var result = ImportDirectory(rootDir, ppu, force);
                if (result.Sheets.Count == 0 && result.Errors.Count == 0)
                {
                    result.Errors.Add("No SpriteCanvas generated sprite sheets found under " + rootDir);
                }
                if (!string.IsNullOrEmpty(reportPath))
                {
                    var dir = Path.GetDirectoryName(reportPath);
                    if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                    File.WriteAllText(reportPath, SerializeBatchResult(result), new UTF8Encoding(false));
                }
                if (result.Errors.Count > 0)
                {
                    foreach (var err in result.Errors) Debug.LogError("[SpriteCanvas] " + err);
                    EditorApplication.Exit(1);
                    return;
                }
                Debug.Log("[SpriteCanvas] BatchImport complete: " + result.Sheets.Count + " sheet(s) imported under " + rootDir);
                EditorApplication.Exit(0);
            }
            catch (Exception e)
            {
                Debug.LogError("[SpriteCanvas] BatchImport exception: " + e);
                EditorApplication.Exit(1);
            }
        }

        static string GetArgValue(string[] args, string flag)
        {
            for (var i = 0; i < args.Length - 1; i++)
                if (string.Equals(args[i], flag, StringComparison.OrdinalIgnoreCase)) return args[i + 1];
            return null;
        }

        static bool HasArgFlag(string[] args, string flag)
        {
            for (var i = 0; i < args.Length; i++)
                if (string.Equals(args[i], flag, StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }

        static string SelectedJsonPath()
        {
            if (!(Selection.activeObject is TextAsset)) return null;
            var path = AssetDatabase.GetAssetPath(Selection.activeObject);
            return path.EndsWith(".json", StringComparison.OrdinalIgnoreCase) ? path : null;
        }

        static string SelectedFolderOrDefault(string fallback)
        {
            if (Selection.activeObject != null)
            {
                var p = AssetDatabase.GetAssetPath(Selection.activeObject);
                if (!string.IsNullOrEmpty(p))
                {
                    if (AssetDatabase.IsValidFolder(p)) return p;
                    var dir = Path.GetDirectoryName(p);
                    if (!string.IsNullOrEmpty(dir)) return dir.Replace('\\', '/');
                }
            }
            return fallback;
        }

        static bool IsValidAssetsRootPath(string cleanPath)
        {
            return string.Equals(cleanPath, "Assets", StringComparison.Ordinal)
                || cleanPath.StartsWith("Assets/", StringComparison.Ordinal);
        }

        static bool IsImportableSheetJson(string assetPath, bool requireGeneratedMarker = false)
        {
            try
            {
                var root = MiniJson.Parse(File.ReadAllText(assetPath)) as Dictionary<string, object>;
                var meta = root != null && root.ContainsKey("meta") ? root["meta"] as Dictionary<string, object> : null;
                if (meta == null || !(meta.ContainsKey("image") && meta["image"] is string)) return false;
                if (requireGeneratedMarker)
                {
                    object gen;
                    if (!meta.TryGetValue("spritecanvas_generated", out gen) || !(gen is bool) || !(bool)gen)
                        return false;
                }
                return File.Exists((Path.GetDirectoryName(assetPath) ?? "").Replace('\\', '/') + "/" + (string)meta["image"]);
            }
            catch (Exception)
            {
                return false;
            }
        }

        static bool TryReadGeneratedSheetHeader(string assetPath, out bool isGenerated, out string characterId, out bool parseFailed)
        {
            isGenerated = false;
            characterId = null;
            parseFailed = false;
            try
            {
                var root = MiniJson.Parse(File.ReadAllText(assetPath)) as Dictionary<string, object>;
                var meta = root != null && root.ContainsKey("meta") ? root["meta"] as Dictionary<string, object> : null;
                if (meta == null) return false;
                object gen;
                if (meta.TryGetValue("spritecanvas_generated", out gen) && gen is bool && (bool)gen)
                    isGenerated = true;
                object cid;
                if (meta.TryGetValue("character_id", out cid) && cid is string && !string.IsNullOrEmpty((string)cid))
                    characterId = (string)cid;
                return isGenerated;
            }
            catch (Exception)
            {
                parseFailed = true;
                return false;
            }
        }

        /// <summary>
        /// Imports every SpriteCanvas-generated Unity sprite sheet JSON found under <paramref name="rootAssetDir"/>.
        /// R2-B13 + N2:
        /// - Only trusts `character.json` manifests explicitly marked as SpriteCanvas Unity manifests (`schema_version == 1`, `engine == "unity"`, non-empty `character_id`).
        /// - Cross-checks EVERY sheet in batch mode for `"spritecanvas_generated": true` AND matching `meta.character_id` so third-party user sheets are NEVER re-sliced!
        /// - Surfaces missing, corrupt, or identity-mismatched expected targets as errors instead of silently skipping.
        /// </summary>
        public static BatchImportResult ImportDirectory(string rootAssetDir, float pixelsPerUnit = 100f, bool force = false)
        {
            var cleanRoot = (rootAssetDir ?? "").Replace('\\', '/').TrimEnd('/');
            if (!IsValidAssetsRootPath(cleanRoot))
                throw new ArgumentException("rootAssetDir must be \"Assets\" or start with \"Assets/\": " + rootAssetDir);
            var result = new BatchImportResult { RootDir = cleanRoot };
            if (!Directory.Exists(cleanRoot))
            {
                result.Errors.Add("Directory not found: " + cleanRoot);
                return result;
            }

            // Collect expected sheet paths ONLY from verified SpriteCanvas Unity character.json manifests (R2-B13)
            var expectedCharacterBySheet = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var charManifests = Directory.GetFiles(cleanRoot, "character.json", SearchOption.AllDirectories);
            Array.Sort(charManifests, StringComparer.OrdinalIgnoreCase);
            foreach (var rawManifest in charManifests)
            {
                var manifestPath = rawManifest.Replace('\\', '/');
                var manifestDir = (Path.GetDirectoryName(manifestPath) ?? "").Replace('\\', '/');
                Dictionary<string, object> root;
                try
                {
                    root = MiniJson.Parse(File.ReadAllText(manifestPath)) as Dictionary<string, object>;
                }
                catch (Exception e)
                {
                    // Only flag corrupt character.json when it sits alongside SpriteCanvas import_report.json
                    if (File.Exists(manifestDir + "/import_report.json"))
                        result.Errors.Add("Corrupt SpriteCanvas character.json at " + manifestPath + ": " + e.Message);
                    continue;
                }
                if (root == null) continue;
                object engObj = null, verObj = null, cidObj = null, animsObj = null;
                var isUnityManifest = root.TryGetValue("engine", out engObj)
                    && string.Equals(engObj as string, "unity", StringComparison.OrdinalIgnoreCase)
                    && root.TryGetValue("schema_version", out verObj)
                    && verObj is double && Math.Abs((double)verObj - 1.0) < 0.0001
                    && root.TryGetValue("character_id", out cidObj)
                    && cidObj is string && !string.IsNullOrEmpty((string)cidObj);
                if (!isUnityManifest) continue; // Ignore non-SpriteCanvas / third-party character.json manifests!

                var manifestCharId = (string)cidObj;
                var anims = root.TryGetValue("animations", out animsObj) ? animsObj as List<object> : null;
                if (anims == null) continue;
                foreach (var entry in anims)
                {
                    var animObj = entry as Dictionary<string, object>;
                    object jsonVal;
                    var jsonRel = animObj != null && animObj.TryGetValue("json", out jsonVal) ? jsonVal as string : null;
                    if (string.IsNullOrEmpty(jsonRel)) continue;
                    var fullTarget = (manifestDir + "/" + jsonRel.Replace('\\', '/')).Replace("//", "/");
                    expectedCharacterBySheet[fullTarget] = manifestCharId;
                    if (!File.Exists(fullTarget))
                    {
                        result.Errors.Add("Expected sheet declared in " + manifestPath + " is missing: " + fullTarget);
                    }
                }
            }

            var jsonFiles = Directory.GetFiles(cleanRoot, "*.json", SearchOption.AllDirectories);
            Array.Sort(jsonFiles, StringComparer.OrdinalIgnoreCase);
            foreach (var rawFile in jsonFiles)
            {
                var assetPath = rawFile.Replace('\\', '/');
                var fileName = Path.GetFileName(assetPath);
                if (string.Equals(fileName, "character.json", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(fileName, "import_report.json", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(fileName, "animations_manifest.json", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                bool markedGenerated, parseFailed;
                string sheetCharId;
                TryReadGeneratedSheetHeader(assetPath, out markedGenerated, out sheetCharId, out parseFailed);
                string expectedCharId;
                var isExpected = expectedCharacterBySheet.TryGetValue(assetPath, out expectedCharId);

                if (isExpected)
                {
                    if (parseFailed)
                    {
                        result.Errors.Add("Corrupt expected SpriteCanvas sheet JSON: " + assetPath);
                        continue;
                    }
                    if (!markedGenerated)
                    {
                        result.Errors.Add("Refusing to import expected sheet without spritecanvas_generated=true marker: " + assetPath);
                        continue;
                    }
                    if (!string.IsNullOrEmpty(expectedCharId) && !string.Equals(sheetCharId, expectedCharId, StringComparison.Ordinal))
                    {
                        result.Errors.Add("Sheet character_id mismatch at " + assetPath + " (expected '" + expectedCharId + "', got '" + (sheetCharId ?? "<null>") + "').");
                        continue;
                    }
                }
                else if (!markedGenerated)
                {
                    // Never touch non-SpriteCanvas user JSONs in upper directories!
                    continue;
                }

                try
                {
                    result.Sheets.Add(ImportSheet(assetPath, pixelsPerUnit, force));
                }
                catch (Exception e)
                {
                    result.Errors.Add(assetPath + ": " + e.Message);
                }
            }
            AssetDatabase.SaveAssets();
            return result;
        }

        /// <summary>
        /// Slices the PNG named by the JSON and writes "&lt;json-name&gt;.anim" next to it.
        /// Returns the main clip asset path (preserved even if the main clip was skipped due to manual edits — N3).
        /// </summary>
        public static string Import(string jsonAssetPath, float pixelsPerUnit = 100f)
        {
            var clips = ImportAll(jsonAssetPath, pixelsPerUnit);
            return clips.Count > 0 ? clips[0] : null;
        }

        /// <summary>
        /// Like <see cref="Import"/>, and returns every clip path in order ("&lt;json-name&gt;.anim" first — N3).
        /// Use <see cref="ImportSheet"/> when you need to distinguish written vs skipped-manual clips.
        /// </summary>
        public static List<string> ImportAll(string jsonAssetPath, float pixelsPerUnit = 100f)
        {
            return ImportSheet(jsonAssetPath, pixelsPerUnit, force: false).AllClips;
        }

        /// <summary>
        /// Full non-destructive sheet import:
        /// - Checks manual edits on existing clips BEFORE re-slicing (B3) using full asset GUID + localFileId signatures.
        /// - Preserves PNG GUID and existing sub-sprite local fileIDs while allocating unique non-zero 64-bit internalIDs
        ///   and spriteIDs for newly added slices (B1), verified after SaveAndReimport().
        /// - Updates ONLY the root SpriteRenderer.m_Sprite curve, leaving user curves and AnimationEvents untouched.
        /// - Respects pixel (Point) vs smooth (Bilinear) filter mode from `meta.filter`.
        /// </summary>
        public static ImportSheetResult ImportSheet(string jsonAssetPath, float pixelsPerUnit = 100f, bool force = false)
        {
            if (string.IsNullOrEmpty(jsonAssetPath) || !jsonAssetPath.StartsWith("Assets/", StringComparison.Ordinal))
                throw new ArgumentException("jsonAssetPath must be a project path starting with Assets/: " + jsonAssetPath);
            if (!(pixelsPerUnit > 0f)) throw new ArgumentException("pixelsPerUnit must be > 0");
            if (!File.Exists(jsonAssetPath)) throw new FileNotFoundException("JSON not found: " + jsonAssetPath);

            var dir = Path.GetDirectoryName(jsonAssetPath).Replace('\\', '/');
            var jsonName = Path.GetFileNameWithoutExtension(jsonAssetPath);
            var sheet = ParseSheet(File.ReadAllText(jsonAssetPath), jsonName);

            var pngPath = dir + "/" + sheet.Image;
            if (!File.Exists(pngPath)) throw new FileNotFoundException("Atlas image named in meta.image not found: " + pngPath);
            int texW, texH;
            ReadPngSize(pngPath, out texW, out texH);
            if (sheet.TexW > 0 && (sheet.TexW != texW || sheet.TexH != texH))
                throw new InvalidDataException("meta.size " + sheet.TexW + "x" + sheet.TexH + " does not match PNG " + texW + "x" + texH);
            sheet.TexW = texW;
            sheet.TexH = texH;
            Validate(sheet);

            AssetDatabase.ImportAsset(pngPath, ImportAssetOptions.ForceSynchronousImport);
            var importer = AssetImporter.GetAtPath(pngPath) as TextureImporter;
            if (importer == null) throw new InvalidOperationException("Not a texture: " + pngPath);
            var textureGuid = AssetDatabase.AssetPathToGUID(pngPath);
            if (string.IsNullOrEmpty(textureGuid)) throw new InvalidOperationException("Texture has no AssetDatabase GUID: " + pngPath);

            // B1: Capture existing sub-sprite internalIDs & spriteIDs BEFORE re-slicing
            Dictionary<string, long> existingInternalIds;
            Dictionary<string, string> existingSpriteGuids;
            ReadExistingSpriteIdentities(importer, out existingInternalIds, out existingSpriteGuids);

            // B3 + R2-N7: Evaluate manual-edit protection BEFORE SaveAndReimport() (using textureGuid + existingInternalIds)
            var spriteBinding = EditorCurveBinding.PPtrCurve("", typeof(SpriteRenderer), "m_Sprite");
            var skipManualClipPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (!force)
            {
                foreach (var c in sheet.Clips)
                {
                    var clipPath = dir + "/" + c.FileName + ".anim";
                    if (ShouldSkipExistingClipForManualEdits(clipPath, spriteBinding, textureGuid, existingInternalIds))
                    {
                        skipManualClipPaths.Add(clipPath);
                    }
                }
                // R2-B3: Before shrinking / removing ANY existing slices, verify no protected curve references them!
                EnsureProtectedCurvesSurviveReslice(dir, pngPath, textureGuid, sheet, existingInternalIds, spriteBinding, skipManualClipPaths);
            }

            importer.textureType = TextureImporterType.Sprite;
            importer.spriteImportMode = SpriteImportMode.Multiple;
            importer.filterMode = sheet.FilterMode;
            importer.textureCompression = TextureImporterCompression.Uncompressed;
            importer.mipmapEnabled = false;
            importer.alphaIsTransparency = true;
            importer.spritePixelsPerUnit = pixelsPerUnit;
            importer.wrapMode = TextureWrapMode.Clamp;
            // Unity's default Max Size is 2048, which would shrink a wider atlas and blur every frame.
            var need = NextPowerOfTwo(Math.Max(texW, texH));
            if (importer.maxTextureSize < need) importer.maxTextureSize = need;
            if (Math.Max(texW, texH) > 16384) Debug.LogWarning("SpriteCanvas: " + pngPath + " is larger than 16384 px, so Unity will shrink it. Split the sheet.");

            var metas = new SpriteMetaData[sheet.Frames.Count];
            for (var i = 0; i < metas.Length; i++)
            {
                var f = sheet.Frames[i];
                metas[i] = new SpriteMetaData
                {
                    name = f.Name,
                    rect = ToUnityRect(texH, f),
                    alignment = (int)SpriteAlignment.Custom,
                    pivot = ToUnityPivot(f),
                };
            }
#pragma warning disable 0618
            importer.spritesheet = metas;
#pragma warning restore 0618
            importer.userData = AtlasOwnershipPrefix + ComputeFileSha256(pngPath);

            // B1: Preserve existing slice IDs AND allocate unique non-zero 64-bit internalIDs + spriteIDs for newly added slices!
            AssignAndPreserveSpriteIdentities(importer, textureGuid, existingInternalIds, existingSpriteGuids);
            importer.SaveAndReimport();

            var result = new ImportSheetResult
            {
                JsonPath = jsonAssetPath,
                TexturePath = pngPath,
                TextureGuid = AssetDatabase.AssetPathToGUID(pngPath),
                FilterMode = sheet.FilterMode,
            };

            var sprites = new Dictionary<string, Sprite>(StringComparer.Ordinal);
            var seenLocalIds = new HashSet<long>();
            foreach (var o in AssetDatabase.LoadAllAssetsAtPath(pngPath))
            {
                var s = o as Sprite;
                if (s == null) continue;
                sprites[s.name] = s;
                string guid;
                long localId;
                if (!AssetDatabase.TryGetGUIDAndLocalFileIdentifier(s, out guid, out localId)
                    || string.IsNullOrEmpty(guid)
                    || !string.Equals(guid, result.TextureGuid, StringComparison.Ordinal)
                    || localId == 0)
                {
                    throw new InvalidOperationException(
                        "Invalid serialized identity for sprite '" + s.name + "' on " + pngPath
                        + " (guid=" + (guid ?? "<null>") + ", localFileId=" + localId.ToString(CultureInfo.InvariantCulture) + ").");
                }
                if (!seenLocalIds.Add(localId))
                {
                    throw new InvalidOperationException(
                        "Duplicate localFileId " + localId.ToString(CultureInfo.InvariantCulture) + " detected on " + pngPath + " (sprite '" + s.name + "').");
                }
                result.Sprites.Add(new SpriteIdEntry { Name = s.name, Guid = guid, LocalFileId = localId });
            }
            if (sprites.Count != sheet.Frames.Count)
            {
                throw new InvalidOperationException(
                    "Expected " + sheet.Frames.Count + " sliced sprites on " + pngPath + " but Unity loaded " + sprites.Count + ".");
            }
            result.Sprites.Sort((a, b) => string.CompareOrdinal(a.Name, b.Name));

            foreach (var c in sheet.Clips)
            {
                var clipPath = dir + "/" + c.FileName + ".anim";
                result.AllClips.Add(clipPath);
                if (skipManualClipPaths.Contains(clipPath))
                {
                    result.SkippedManualClips.Add(clipPath);
                    continue;
                }
                WriteClipNonDestructive(clipPath, c, sprites, sheet.Loop, spriteBinding);
                result.WrittenClips.Add(clipPath);
            }
            AssetDatabase.SaveAssets();
            return result;
        }

        static bool IsValidSpriteGuidString(string raw)
        {
            if (string.IsNullOrEmpty(raw) || raw.Length != 32) return false;
            var allZero = true;
            for (var i = 0; i < raw.Length; i++)
            {
                var ch = raw[i];
                var hex = (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
                if (!hex) return false;
                if (ch != '0') allZero = false;
            }
            // Reject Unity's zero-prefix placeholder like 00000000000000000800000000000000
            if (allZero || raw.StartsWith("0000000000000000", StringComparison.Ordinal)) return false;
            return true;
        }

        static void ReadExistingSpriteIdentities(
            TextureImporter importer,
            out Dictionary<string, long> existingIds,
            out Dictionary<string, string> existingSpriteGuids)
        {
            existingIds = new Dictionary<string, long>(StringComparer.Ordinal);
            existingSpriteGuids = new Dictionary<string, string>(StringComparer.Ordinal);
            var so = new SerializedObject(importer);

            var nameFileIdTable = so.FindProperty("m_SpriteSheet.m_NameFileIdTable");
            if (nameFileIdTable != null && nameFileIdTable.isArray)
            {
                for (var i = 0; i < nameFileIdTable.arraySize; i++)
                {
                    var elem = nameFileIdTable.GetArrayElementAtIndex(i);
                    var first = elem.FindPropertyRelative("first");
                    var second = elem.FindPropertyRelative("second");
                    if (first != null && second != null && !string.IsNullOrEmpty(first.stringValue) && second.longValue != 0)
                        existingIds[first.stringValue] = second.longValue;
                }
            }

            var idTable = so.FindProperty("m_InternalIDToNameTable");
            if (idTable != null && idTable.isArray)
            {
                for (var i = 0; i < idTable.arraySize; i++)
                {
                    var elem = idTable.GetArrayElementAtIndex(i);
                    var first = elem.FindPropertyRelative("first");
                    var second = elem.FindPropertyRelative("second");
                    if (first != null && second != null && !string.IsNullOrEmpty(second.stringValue))
                    {
                        var idProp = first.FindPropertyRelative("second");
                        if (idProp != null && idProp.longValue != 0 && !existingIds.ContainsKey(second.stringValue))
                            existingIds[second.stringValue] = idProp.longValue;
                    }
                }
            }

            var spriteArray = so.FindProperty("m_SpriteSheet.m_Sprites");
            if (spriteArray != null && spriteArray.isArray)
            {
                for (var i = 0; i < spriteArray.arraySize; i++)
                {
                    var sp = spriteArray.GetArrayElementAtIndex(i);
                    var nameProp = sp.FindPropertyRelative("m_Name");
                    var internalProp = sp.FindPropertyRelative("m_InternalID");
                    var spriteIdProp = sp.FindPropertyRelative("m_SpriteID");
                    if (nameProp == null || string.IsNullOrEmpty(nameProp.stringValue)) continue;
                    var name = nameProp.stringValue;
                    if (internalProp != null && internalProp.longValue != 0 && !existingIds.ContainsKey(name))
                        existingIds[name] = internalProp.longValue;
                    if (spriteIdProp != null && IsValidSpriteGuidString(spriteIdProp.stringValue))
                        existingSpriteGuids[name] = spriteIdProp.stringValue;
                }
            }
        }

        static long DeriveUniqueNonZeroInternalId(string textureGuid, string spriteName, HashSet<long> usedIds)
        {
            using (var sha = SHA256.Create())
            {
                for (var attempt = 0; attempt < 1024; attempt++)
                {
                    var seed = textureGuid + "|" + spriteName + (attempt == 0 ? "" : "|" + attempt.ToString(CultureInfo.InvariantCulture));
                    var hash = sha.ComputeHash(Encoding.UTF8.GetBytes(seed));
                    long val = 0;
                    for (var b = 0; b < 8; b++) val = (val << 8) | hash[b];
                    if (val != 0 && usedIds.Add(val)) return val;
                }
            }
            throw new InvalidOperationException("Failed to allocate unique non-zero internalID for sprite '" + spriteName + "'.");
        }

        static void AssignAndPreserveSpriteIdentities(
            TextureImporter importer,
            string textureGuid,
            Dictionary<string, long> existingIds,
            Dictionary<string, string> existingSpriteGuids)
        {
            var finalIds = new Dictionary<string, long>(existingIds, StringComparer.Ordinal);
            var usedIds = new HashSet<long>();
            foreach (var kv in finalIds)
                if (kv.Value != 0) usedIds.Add(kv.Value);

            var so = new SerializedObject(importer);
            var spriteArray = so.FindProperty("m_SpriteSheet.m_Sprites");
            if (spriteArray != null && spriteArray.isArray)
            {
                for (var i = 0; i < spriteArray.arraySize; i++)
                {
                    var sp = spriteArray.GetArrayElementAtIndex(i);
                    var nameProp = sp.FindPropertyRelative("m_Name");
                    var internalProp = sp.FindPropertyRelative("m_InternalID");
                    var spriteIdProp = sp.FindPropertyRelative("m_SpriteID");
                    if (nameProp == null || string.IsNullOrEmpty(nameProp.stringValue)) continue;
                    var name = nameProp.stringValue;

                    long assignedId;
                    if (!finalIds.TryGetValue(name, out assignedId) || assignedId == 0)
                    {
                        assignedId = DeriveUniqueNonZeroInternalId(textureGuid, name, usedIds);
                        finalIds[name] = assignedId;
                    }
                    if (internalProp != null) internalProp.longValue = assignedId;

                    if (spriteIdProp != null)
                    {
                        string existingGuid;
                        if (existingSpriteGuids.TryGetValue(name, out existingGuid) && IsValidSpriteGuidString(existingGuid))
                            spriteIdProp.stringValue = existingGuid;
                        else if (!IsValidSpriteGuidString(spriteIdProp.stringValue))
                            spriteIdProp.stringValue = GUID.Generate().ToString();
                    }
                }
            }

            // Keep Unity 2022.2+ m_SpriteSheet.m_NameFileIdTable synchronized with every preserved + newly allocated ID (B1)
            var nameFileIdTable = so.FindProperty("m_SpriteSheet.m_NameFileIdTable");
            if (nameFileIdTable != null && nameFileIdTable.isArray)
            {
                var present = new HashSet<string>(StringComparer.Ordinal);
                for (var i = 0; i < nameFileIdTable.arraySize; i++)
                {
                    var elem = nameFileIdTable.GetArrayElementAtIndex(i);
                    var first = elem.FindPropertyRelative("first");
                    var second = elem.FindPropertyRelative("second");
                    if (first != null && second != null && !string.IsNullOrEmpty(first.stringValue))
                    {
                        present.Add(first.stringValue);
                        long assigned;
                        if (finalIds.TryGetValue(first.stringValue, out assigned) && assigned != 0)
                            second.longValue = assigned;
                    }
                }
                foreach (var kv in finalIds)
                {
                    if (kv.Value == 0 || present.Contains(kv.Key)) continue;
                    var idx = nameFileIdTable.arraySize;
                    nameFileIdTable.InsertArrayElementAtIndex(idx);
                    var elem = nameFileIdTable.GetArrayElementAtIndex(idx);
                    var first = elem.FindPropertyRelative("first");
                    var second = elem.FindPropertyRelative("second");
                    if (first != null) first.stringValue = kv.Key;
                    if (second != null) second.longValue = kv.Value;
                }
            }

            // Also synchronize m_InternalIDToNameTable for Unity versions / importers reading it
            var idTable = so.FindProperty("m_InternalIDToNameTable");
            if (idTable != null && idTable.isArray)
            {
                var present = new HashSet<string>(StringComparer.Ordinal);
                for (var i = 0; i < idTable.arraySize; i++)
                {
                    var elem = idTable.GetArrayElementAtIndex(i);
                    var second = elem.FindPropertyRelative("second");
                    var first = elem.FindPropertyRelative("first");
                    var idProp = first != null ? first.FindPropertyRelative("second") : null;
                    if (second != null && !string.IsNullOrEmpty(second.stringValue))
                    {
                        present.Add(second.stringValue);
                        long assigned;
                        if (idProp != null && finalIds.TryGetValue(second.stringValue, out assigned) && assigned != 0)
                            idProp.longValue = assigned;
                    }
                }
                foreach (var kv in finalIds)
                {
                    if (kv.Value == 0 || present.Contains(kv.Key)) continue;
                    var idx = idTable.arraySize;
                    idTable.InsertArrayElementAtIndex(idx);
                    var elem = idTable.GetArrayElementAtIndex(idx);
                    var first = elem.FindPropertyRelative("first");
                    var second = elem.FindPropertyRelative("second");
                    if (first != null && second != null)
                    {
                        var typeProp = first.FindPropertyRelative("first");
                        var idProp = first.FindPropertyRelative("second");
                        if (typeProp != null) typeProp.intValue = 213; // Unity Sprite ClassID
                        if (idProp != null) idProp.longValue = kv.Value;
                        second.stringValue = kv.Key;
                    }
                }
            }

            so.ApplyModifiedPropertiesWithoutUndo();
        }

        sealed class YamlPPtrRef
        {
            public string Guid;
            public long LocalFileId;
        }

        sealed class YamlPPtrCurve
        {
            public string Path = "";
            public string Attribute = "";
            public int ClassId;
            public List<YamlPPtrRef> Keys = new List<YamlPPtrRef>();
        }

        static readonly Regex YamlFileIdRegex = new Regex(@"fileID:\s*(-?\d+)", RegexOptions.Compiled);
        static readonly Regex YamlGuidRegex = new Regex(@"guid:\s*([0-9a-fA-F]{32})", RegexOptions.Compiled);
        static readonly Regex YamlInlineGuidMapRegex = new Regex(@"\{[^{}\r\n]*guid:\s*([0-9a-fA-F]{32})[^{}\r\n]*\}", RegexOptions.Compiled);

        static string UnquoteYamlScalar(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return "";
            if (raw.Length >= 2 && raw[0] == '\'' && raw[raw.Length - 1] == '\'')
                return raw.Substring(1, raw.Length - 2).Replace("''", "'");
            if (raw.Length >= 2 && raw[0] == '"' && raw[raw.Length - 1] == '"')
                return raw.Substring(1, raw.Length - 2).Replace("\\\"", "\"").Replace("\\\\", "\\");
            return raw;
        }

        /// <summary>
        /// Reads serialized m_PPtrCurves from a text-mode .anim file so missing Sprite PPtrs
        /// (dropped when Unity auto-reimports a shrunken PNG before BatchImport runs) still retain their exact GUID + localFileId.
        /// </summary>
        static List<YamlPPtrCurve> TryReadAnimYamlPPtrCurves(string clipAssetPath)
        {
            if (string.IsNullOrEmpty(clipAssetPath) || !File.Exists(clipAssetPath)) return null;
            string[] lines;
            try { lines = File.ReadAllLines(clipAssetPath, Encoding.UTF8); }
            catch { return null; }
            if (lines.Length == 0 || !lines[0].StartsWith("%YAML", StringComparison.Ordinal)) return null;

            var curves = new List<YamlPPtrCurve>();
            var inPPtr = false;
            YamlPPtrCurve current = null;
            for (var i = 0; i < lines.Length; i++)
            {
                var line = lines[i];
                if (!inPPtr)
                {
                    if (line == "  m_PPtrCurves:") inPPtr = true;
                    continue;
                }
                if (line.Length >= 3 && line[0] == ' ' && line[1] == ' ' && line[2] != ' ' && line[2] != '-')
                    break;
                if (line.StartsWith("  - ", StringComparison.Ordinal))
                {
                    current = new YamlPPtrCurve();
                    curves.Add(current);
                    continue;
                }
                if (current == null) continue;
                var t = line.Trim();
                if (t.StartsWith("value:", StringComparison.Ordinal))
                {
                    long fid = 0;
                    string guid = null;
                    var fm = YamlFileIdRegex.Match(t);
                    if (fm.Success) long.TryParse(fm.Groups[1].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out fid);
                    var gm = YamlGuidRegex.Match(t);
                    if (gm.Success) guid = gm.Groups[1].Value.ToLowerInvariant();
                    current.Keys.Add(new YamlPPtrRef { Guid = guid, LocalFileId = fid });
                }
                else if (t.StartsWith("attribute:", StringComparison.Ordinal))
                {
                    current.Attribute = UnquoteYamlScalar(t.Substring("attribute:".Length).Trim());
                }
                else if (t.StartsWith("path:", StringComparison.Ordinal))
                {
                    current.Path = UnquoteYamlScalar(t.Substring("path:".Length).Trim());
                }
                else if (t.StartsWith("classID:", StringComparison.Ordinal))
                {
                    int cid;
                    if (int.TryParse(t.Substring("classID:".Length).Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out cid))
                        current.ClassId = cid;
                }
            }
            return curves;
        }

        static YamlPPtrCurve FindMatchingYamlCurve(List<YamlPPtrCurve> curves, EditorCurveBinding binding, int keyCount)
        {
            if (curves == null) return null;
            for (var i = 0; i < curves.Count; i++)
            {
                var c = curves[i];
                if (string.Equals(c.Path, binding.path ?? "", StringComparison.Ordinal)
                    && string.Equals(c.Attribute, binding.propertyName ?? "", StringComparison.Ordinal)
                    && c.Keys.Count == keyCount)
                {
                    return c;
                }
            }
            return null;
        }

        /// <summary>
        /// V3 signature binds every keyframe's full asset identity (GUID + 64-bit localFileId) and distinguishes null refs (B3).
        /// Catches manual replacement of a keyframe with a same-named Sprite from a different PNG, while recovering dangling PPtrs
        /// from .anim YAML if Unity auto-reimported a shrunken PNG before BatchImport ran.
        /// </summary>
        static string ComputeSpriteTrackSignatureV3(AnimationClip clip, string clipPath, EditorCurveBinding spriteBinding)
        {
            var keys = AnimationUtility.GetObjectReferenceCurve(clip, spriteBinding);
            var settings = AnimationUtility.GetAnimationClipSettings(clip);
            YamlPPtrCurve yamlCurve = null;
            var loadedYaml = false;
            var sb = new StringBuilder();
            sb.Append("v3|");
            sb.Append(clip.frameRate.ToString("R", CultureInfo.InvariantCulture));
            sb.Append('|');
            sb.Append(settings.loopTime ? '1' : '0');
            if (keys != null)
            {
                for (var i = 0; i < keys.Length; i++)
                {
                    sb.Append('|');
                    sb.Append(keys[i].time.ToString("R", CultureInfo.InvariantCulture));
                    sb.Append(':');
                    if (keys[i].value == null)
                    {
                        if (!loadedYaml)
                        {
                            loadedYaml = true;
                            yamlCurve = FindMatchingYamlCurve(TryReadAnimYamlPPtrCurves(clipPath), spriteBinding, keys.Length);
                        }
                        if (yamlCurve != null && i < yamlCurve.Keys.Count
                            && !string.IsNullOrEmpty(yamlCurve.Keys[i].Guid)
                            && yamlCurve.Keys[i].LocalFileId != 0)
                        {
                            sb.Append(yamlCurve.Keys[i].Guid).Append(':').Append(yamlCurve.Keys[i].LocalFileId.ToString(CultureInfo.InvariantCulture));
                        }
                        else
                        {
                            sb.Append("<null>");
                        }
                    }
                    else
                    {
                        string guid;
                        long localId;
                        if (AssetDatabase.TryGetGUIDAndLocalFileIdentifier(keys[i].value, out guid, out localId)
                            && !string.IsNullOrEmpty(guid) && localId != 0)
                        {
                            sb.Append(guid).Append(':').Append(localId.ToString(CultureInfo.InvariantCulture));
                        }
                        else
                        {
                            sb.Append("<unpersisted>:").Append(keys[i].value.name);
                        }
                    }
                }
            }
            return ComputeStringSha256(sb.ToString());
        }

        /// <summary>Legacy V2 signature verifier used only to safely migrate unmodified V2 clips to V3.</summary>
        static string ComputeSpriteTrackSignatureV2(AnimationClip clip, EditorCurveBinding spriteBinding)
        {
            var keys = AnimationUtility.GetObjectReferenceCurve(clip, spriteBinding);
            var settings = AnimationUtility.GetAnimationClipSettings(clip);
            var sb = new StringBuilder();
            sb.Append(clip.frameRate.ToString("R", CultureInfo.InvariantCulture));
            sb.Append('|');
            sb.Append(settings.loopTime ? '1' : '0');
            if (keys != null)
            {
                for (var i = 0; i < keys.Length; i++)
                {
                    sb.Append('|');
                    sb.Append(keys[i].time.ToString("R", CultureInfo.InvariantCulture));
                    sb.Append(':');
                    sb.Append(keys[i].value != null ? keys[i].value.name : "<null>");
                }
            }
            return ComputeStringSha256(sb.ToString());
        }

        /// <summary>
        /// R2-B3: Detects if shrinking or removing slices on `pngPath` would break any protected curve
        /// (all curves on a skipped manual clip, or any user-added non-root curve on an auto-updated clip).
        /// Inspects BOTH TextureImporter's existing slice IDs + live sub-sprites AND .anim YAML PPtrs (so even if Unity
        /// auto-reimported the shrunken PNG on startup and dropped out-of-bounds sub-sprites before BatchImport ran,
        /// dangling references to removed slices are still caught before SaveAndReimport()).
        /// </summary>
        static void EnsureProtectedCurvesSurviveReslice(
            string dir,
            string pngPath,
            string textureGuid,
            SheetInfo sheet,
            Dictionary<string, long> existingInternalIds,
            EditorCurveBinding rootSpriteBinding,
            HashSet<string> skipManualClipPaths)
        {
            var newSliceNames = new HashSet<string>(StringComparer.Ordinal);
            foreach (var f in sheet.Frames) newSliceNames.Add(f.Name);

            var keptLocalIds = new HashSet<long>();
            var removedLocalIds = new Dictionary<long, string>();
            if (existingInternalIds != null)
            {
                foreach (var kv in existingInternalIds)
                {
                    if (kv.Value == 0) continue;
                    if (newSliceNames.Contains(kv.Key)) keptLocalIds.Add(kv.Value);
                    else removedLocalIds[kv.Value] = kv.Key;
                }
            }
            foreach (var obj in AssetDatabase.LoadAllAssetsAtPath(pngPath))
            {
                var sp = obj as Sprite;
                if (sp == null) continue;
                string g;
                long lid;
                if (AssetDatabase.TryGetGUIDAndLocalFileIdentifier(sp, out g, out lid)
                    && string.Equals(g, textureGuid, StringComparison.OrdinalIgnoreCase)
                    && lid != 0)
                {
                    if (newSliceNames.Contains(sp.name)) keptLocalIds.Add(lid);
                    else removedLocalIds[lid] = sp.name;
                }
            }
            foreach (var kid in keptLocalIds) removedLocalIds.Remove(kid);
            if (removedLocalIds.Count == 0) return;

            foreach (var c in sheet.Clips)
            {
                var clipPath = dir + "/" + c.FileName + ".anim";
                var clip = AssetDatabase.LoadAssetAtPath<AnimationClip>(clipPath);
                if (clip == null) continue;
                var clipSkipped = skipManualClipPaths.Contains(clipPath);
                List<YamlPPtrCurve> yamlCurves = null;
                var loadedYaml = false;
                foreach (var binding in AnimationUtility.GetObjectReferenceCurveBindings(clip))
                {
                    var isRootSpriteCurve = binding.path == rootSpriteBinding.path
                        && binding.type == rootSpriteBinding.type
                        && binding.propertyName == rootSpriteBinding.propertyName;
                    // On an auto-updated clip, the root m_Sprite curve is about to be rewritten; all other curves are protected!
                    // On a skipped manual clip, EVERY ObjectReference curve (including root m_Sprite) is protected!
                    if (!clipSkipped && isRootSpriteCurve) continue;

                    var keys = AnimationUtility.GetObjectReferenceCurve(clip, binding);
                    if (keys == null) continue;
                    YamlPPtrCurve yamlCurve = null;
                    for (var i = 0; i < keys.Length; i++)
                    {
                        string kg = null;
                        long kid = 0;
                        if (keys[i].value != null)
                        {
                            AssetDatabase.TryGetGUIDAndLocalFileIdentifier(keys[i].value, out kg, out kid);
                        }
                        else
                        {
                            if (!loadedYaml)
                            {
                                loadedYaml = true;
                                yamlCurves = TryReadAnimYamlPPtrCurves(clipPath);
                            }
                            if (yamlCurve == null && yamlCurves != null)
                                yamlCurve = FindMatchingYamlCurve(yamlCurves, binding, keys.Length);
                            if (yamlCurve != null && i < yamlCurve.Keys.Count)
                            {
                                kg = yamlCurve.Keys[i].Guid;
                                kid = yamlCurve.Keys[i].LocalFileId;
                            }
                        }

                        string removedName;
                        if (!string.IsNullOrEmpty(kg)
                            && string.Equals(kg, textureGuid, StringComparison.OrdinalIgnoreCase)
                            && kid != 0
                            && !keptLocalIds.Contains(kid)
                            && removedLocalIds.TryGetValue(kid, out removedName))
                        {
                            throw new InvalidOperationException(
                                "Refusing destructive re-slice of '" + pngPath + "': protected curve '"
                                + (string.IsNullOrEmpty(binding.path) ? "<root>" : binding.path) + "." + binding.propertyName
                                + "' in '" + clipPath + "' references slice '" + removedName
                                + "' which would be removed. Update/remove that reference or re-run with force=true.");
                        }
                    }
                }
            }

            // B9: Also scan ALL external .anim, .prefab, and .unity assets under Assets/ for references to removed slices!
            var ownAutoUpdatedClipPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var c in sheet.Clips)
            {
                var cp = dir + "/" + c.FileName + ".anim";
                if (!skipManualClipPaths.Contains(cp)) ownAutoUpdatedClipPaths.Add(cp);
            }
            ScanExternalAssetsForRemovedSprites(pngPath, textureGuid, removedLocalIds, ownAutoUpdatedClipPaths);
        }

        static bool IsUnityTextYamlFile(string filePath)
        {
            var header = new byte[5];
            int read;
            using (var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            {
                read = fs.Read(header, 0, header.Length);
            }
            return read == 5 && header[0] == '%' && header[1] == 'Y' && header[2] == 'A' && header[3] == 'M' && header[4] == 'L';
        }

        static void ScanExternalAssetsForRemovedSprites(
            string pngPath,
            string textureGuid,
            Dictionary<long, string> removedLocalIds,
            HashSet<string> ownAutoUpdatedClipPaths)
        {
            if (removedLocalIds == null || removedLocalIds.Count == 0 || !Directory.Exists("Assets")) return;
            var allFiles = Directory.GetFiles("Assets", "*.*", SearchOption.AllDirectories);
            foreach (var file in allFiles)
            {
                var ext = Path.GetExtension(file);
                if (!string.Equals(ext, ".anim", StringComparison.OrdinalIgnoreCase)
                    && !string.Equals(ext, ".prefab", StringComparison.OrdinalIgnoreCase)
                    && !string.Equals(ext, ".unity", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                var assetPath = file.Replace('\\', '/');
                if (ownAutoUpdatedClipPaths != null && ownAutoUpdatedClipPaths.Contains(assetPath)) continue;

                if (!IsUnityTextYamlFile(file))
                {
                    throw new InvalidOperationException(
                        "Refusing destructive re-slice of '" + pngPath + "': binary-serialized Unity asset '" + assetPath
                        + "' cannot be scanned for references to removed slices. Switch Project Settings -> Editor -> Asset Serialization to Force Text or re-run with force=true.");
                }

                string text;
                try { text = File.ReadAllText(file, Encoding.UTF8); }
                catch (Exception ex)
                {
                    throw new InvalidOperationException(
                        "Refusing destructive re-slice of '" + pngPath + "': could not read '" + assetPath
                        + "' to verify external Sprite references (" + ex.Message + "). Re-run with force=true to override.");
                }
                if (text.IndexOf(textureGuid, StringComparison.OrdinalIgnoreCase) < 0) continue;

                var matches = YamlInlineGuidMapRegex.Matches(text);
                for (var i = 0; i < matches.Count; i++)
                {
                    var m = matches[i];
                    var guid = m.Groups[1].Value;
                    if (!string.Equals(guid, textureGuid, StringComparison.OrdinalIgnoreCase)) continue;
                    var fm = YamlFileIdRegex.Match(m.Value);
                    long fid = 0;
                    if (!fm.Success || !long.TryParse(fm.Groups[1].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out fid) || fid == 0)
                        continue;
                    string removedName = null;
                    if (removedLocalIds.TryGetValue(fid, out removedName))
                    {
                        throw new InvalidOperationException(
                            "Refusing destructive re-slice of '" + pngPath + "': external asset '" + assetPath
                            + "' references slice '" + removedName + "' (fileID=" + fid.ToString(CultureInfo.InvariantCulture)
                            + ") which would be removed. Update or remove that reference first, or re-run with force=true.");
                    }
                }
            }
        }

        static bool ShouldSkipExistingClipForManualEdits(
            string clipPath,
            EditorCurveBinding spriteBinding,
            string expectedTextureGuid,
            Dictionary<string, long> existingInternalIds)
        {
            var clip = AssetDatabase.LoadAssetAtPath<AnimationClip>(clipPath);
            if (clip == null) return false;
            var existingImporter = AssetImporter.GetAtPath(clipPath);
            var userData = existingImporter != null ? (existingImporter.userData ?? "") : "";
            if (userData.StartsWith(ClipOwnershipPrefixV3, StringComparison.Ordinal))
            {
                var expectedSig = userData.Substring(ClipOwnershipPrefixV3.Length);
                var currentSig = ComputeSpriteTrackSignatureV3(clip, clipPath, spriteBinding);
                if (!string.Equals(expectedSig, currentSig, StringComparison.Ordinal))
                {
                    Debug.LogWarning("[SpriteCanvas] Skipping clip whose m_Sprite track was manually edited (pass force=true to overwrite): " + clipPath);
                    return true;
                }
                return false;
            }
            if (userData.StartsWith(ClipOwnershipPrefixV2, StringComparison.Ordinal))
            {
                var expectedSig = userData.Substring(ClipOwnershipPrefixV2.Length);
                var currentSig = ComputeSpriteTrackSignatureV2(clip, spriteBinding);
                if (!string.Equals(expectedSig, currentSig, StringComparison.Ordinal))
                {
                    Debug.LogWarning("[SpriteCanvas] Skipping V2 clip whose m_Sprite track was manually edited (pass force=true to overwrite): " + clipPath);
                    return true;
                }
                // R2-N7: During V2 -> V3 migration, ALSO verify every keyframe belongs to this PNG and matches an existing slice identity!
                var keys = AnimationUtility.GetObjectReferenceCurve(clip, spriteBinding);
                if (keys != null)
                {
                    for (var i = 0; i < keys.Length; i++)
                    {
                        if (keys[i].value == null) return true;
                        string kg;
                        long kid;
                        long expectedId;
                        if (!AssetDatabase.TryGetGUIDAndLocalFileIdentifier(keys[i].value, out kg, out kid)
                            || !string.Equals(kg, expectedTextureGuid, StringComparison.Ordinal)
                            || !existingInternalIds.TryGetValue(keys[i].value.name, out expectedId)
                            || expectedId != kid)
                        {
                            Debug.LogWarning("[SpriteCanvas] Skipping V2 clip during migration because a keyframe references an external or unrecognized sprite: " + clipPath);
                            return true;
                        }
                    }
                }
                return false;
            }
            Debug.LogWarning("[SpriteCanvas] Skipping existing non-SpriteCanvas clip (pass force=true to overwrite): " + clipPath);
            return true;
        }

        static void WriteClipNonDestructive(
            string clipPath,
            ClipInfo c,
            Dictionary<string, Sprite> sprites,
            bool loop,
            EditorCurveBinding spriteBinding)
        {
            var durations = new int[c.Frames.Count];
            for (var i = 0; i < durations.Length; i++) durations[i] = c.Frames[i].DurationMs;
            var times = CumulativeTimes(durations);
            var keys = new List<ObjectReferenceKeyframe>();
            for (var i = 0; i < c.Frames.Count; i++)
            {
                Sprite sp;
                if (!sprites.TryGetValue(c.Frames[i].Name, out sp))
                    throw new InvalidOperationException("Sprite missing after import: " + c.Frames[i].Name);
                keys.Add(new ObjectReferenceKeyframe { time = times[i], value = sp });
            }
            // Unity ends a sprite clip one sample (1 / frameRate) after its last key. To hold the last
            // sprite for its full duration, repeat it one sample before the end, unless the last
            // frame is only one sample long already.
            var frameRate = FrameRateFor(durations);
            var holdTime = HoldKeyTime(times, frameRate);
            if (holdTime >= 0f) keys.Add(new ObjectReferenceKeyframe { time = holdTime, value = keys[keys.Count - 1].value });

            var clip = AssetDatabase.LoadAssetAtPath<AnimationClip>(clipPath);
            var isNew = clip == null;
            if (isNew) clip = new AnimationClip { name = c.FileName };

            // Non-destructive update: touch ONLY the root SpriteRenderer.m_Sprite curve!
            // User-added ObjectReference curves, Float/Transform/Color curves, and AnimationEvents remain 100% intact.
            clip.frameRate = frameRate;
            AnimationUtility.SetObjectReferenceCurve(clip, spriteBinding, keys.ToArray());
            var settings = AnimationUtility.GetAnimationClipSettings(clip);
            settings.loopTime = loop;
            AnimationUtility.SetAnimationClipSettings(clip, settings);

            if (isNew) AssetDatabase.CreateAsset(clip, clipPath);
            else EditorUtility.SetDirty(clip);

            var clipImporter = AssetImporter.GetAtPath(clipPath);
            if (clipImporter != null)
            {
                clipImporter.userData = ClipOwnershipPrefixV3 + ComputeSpriteTrackSignatureV3(clip, clipPath, spriteBinding);
                EditorUtility.SetDirty(clipImporter);
            }
        }

        // ---- Math (internal so check harnesses can reach it) ----

        static int NextPowerOfTwo(int v)
        {
            var p = 32;
            while (p < v && p < 16384) p *= 2;
            return p;
        }

        /// <summary>JSON rect (top-left origin) to Unity rect (bottom-left origin).</summary>
        internal static Rect ToUnityRect(int texH, FrameInfo f)
        {
            return new Rect(f.X, texH - f.Y - f.H, f.W, f.H);
        }

        /// <summary>
        /// Pivot is a fraction of the source canvas from top-left. Result is a fraction of the
        /// trimmed rect from bottom-left, so the pivot lands on the GameObject origin.
        /// </summary>
        internal static Vector2 ToUnityPivot(FrameInfo f)
        {
            var px = f.PivotX * f.SrcW;
            var py = f.PivotY * f.SrcH;
            return new Vector2((px - f.SssX) / f.W, 1f - (py - f.SssY) / f.H);
        }

        /// <summary>Key times in seconds: n start times plus the total at index n.</summary>
        internal static float[] CumulativeTimes(int[] durationsMs)
        {
            var t = new float[durationsMs.Length + 1];
            long acc = 0;
            for (var i = 0; i < durationsMs.Length; i++)
            {
                t[i] = acc / 1000f;
                acc += durationsMs[i];
            }
            t[durationsMs.Length] = acc / 1000f;
            return t;
        }

        /// <summary>
        /// Time of the extra key that holds the last sprite, or -1 when none is needed. The clip
        /// then lasts exactly the total duration (last key + one sample).
        /// </summary>
        internal static float HoldKeyTime(float[] times, float frameRate)
        {
            var n = times.Length - 1;
            var hold = times[n] - 1f / frameRate;
            return hold - times[n - 1] > 0.5f / frameRate ? hold : -1f;
        }

        internal static float FrameRateFor(int[] durationsMs)
        {
            var g = 0;
            foreach (var d in durationsMs) g = Gcd(g, d);
            if (g <= 0) return 1000f;
            return Math.Min(1000f, 1000f / g);
        }

        static int Gcd(int a, int b)
        {
            while (b != 0) { var t = a % b; a = b; b = t; }
            return a;
        }

        static string ComputeStringSha256(string text)
        {
            using (var sha = SHA256.Create())
            {
                var bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(text));
                var sb = new StringBuilder(bytes.Length * 2);
                for (var i = 0; i < bytes.Length; i++) sb.Append(bytes[i].ToString("x2"));
                return sb.ToString();
            }
        }

        static string ComputeFileSha256(string path)
        {
            using (var sha = SHA256.Create())
            using (var fs = File.OpenRead(path))
            {
                var bytes = sha.ComputeHash(fs);
                var sb = new StringBuilder(bytes.Length * 2);
                for (var i = 0; i < bytes.Length; i++) sb.Append(bytes[i].ToString("x2"));
                return sb.ToString();
            }
        }

        static string EscapeJson(string s)
        {
            if (s == null) return "";
            return s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\n", "\\n").Replace("\r", "\\r").Replace("\t", "\\t");
        }

        static string SerializeBatchResult(BatchImportResult r)
        {
            var sb = new StringBuilder();
            sb.Append("{\"root_dir\":\"").Append(EscapeJson(r.RootDir)).Append("\",\"sheets\":[");
            for (var i = 0; i < r.Sheets.Count; i++)
            {
                if (i > 0) sb.Append(',');
                var s = r.Sheets[i];
                sb.Append("{\"json_path\":\"").Append(EscapeJson(s.JsonPath))
                  .Append("\",\"texture_path\":\"").Append(EscapeJson(s.TexturePath))
                  .Append("\",\"texture_guid\":\"").Append(EscapeJson(s.TextureGuid))
                  .Append("\",\"filter_mode\":\"").Append(s.FilterMode == FilterMode.Bilinear ? "linear" : "nearest")
                  .Append("\",\"written_clips\":[");
                for (var j = 0; j < s.WrittenClips.Count; j++)
                {
                    if (j > 0) sb.Append(',');
                    sb.Append('"').Append(EscapeJson(s.WrittenClips[j])).Append('"');
                }
                sb.Append("],\"skipped_manual_clips\":[");
                for (var j = 0; j < s.SkippedManualClips.Count; j++)
                {
                    if (j > 0) sb.Append(',');
                    sb.Append('"').Append(EscapeJson(s.SkippedManualClips[j])).Append('"');
                }
                sb.Append("],\"sprites\":[");
                for (var j = 0; j < s.Sprites.Count; j++)
                {
                    if (j > 0) sb.Append(',');
                    var sp = s.Sprites[j];
                    // N1: Serialize 64-bit localFileId as exact decimal string to prevent JS IEEE-754 precision loss!
                    sb.Append("{\"name\":\"").Append(EscapeJson(sp.Name))
                      .Append("\",\"guid\":\"").Append(EscapeJson(sp.Guid))
                      .Append("\",\"local_file_id\":\"").Append(sp.LocalFileId.ToString(CultureInfo.InvariantCulture))
                      .Append("\"}");
                }
                sb.Append("]}");
            }
            sb.Append("],\"errors\":[");
            for (var i = 0; i < r.Errors.Count; i++)
            {
                if (i > 0) sb.Append(',');
                sb.Append('"').Append(EscapeJson(r.Errors[i])).Append('"');
            }
            sb.Append("]}\n");
            return sb.ToString();
        }

        // ---- Parsing / validation ----

        internal static SheetInfo ParseSheet(string json, string jsonName)
        {
            var root = MiniJson.Parse(json) as Dictionary<string, object>;
            if (root == null) throw new InvalidDataException("JSON root must be an object");
            var meta = Obj(root, "meta");
            var framesObj = Obj(root, "frames");
            var filterMode = FilterMode.Point;
            object rawFilter;
            if (meta.TryGetValue("filter", out rawFilter) && rawFilter is string)
            {
                var fStr = ((string)rawFilter).Trim().ToLowerInvariant();
                if (fStr == "linear" || fStr == "bilinear" || fStr == "smooth") filterMode = FilterMode.Bilinear;
            }
            object rawGen;
            var isGen = meta.TryGetValue("spritecanvas_generated", out rawGen) && rawGen is bool && (bool)rawGen;
            object rawCharId;
            var charId = meta.TryGetValue("character_id", out rawCharId) ? rawCharId as string : null;
            var sheet = new SheetInfo
            {
                Image = Str(meta, "image"),
                Loop = meta.ContainsKey("loop") && meta["loop"] is bool && (bool)meta["loop"],
                FilterMode = filterMode,
                SpriteCanvasGenerated = isGen,
                CharacterId = charId,
            };
            if (meta.ContainsKey("size") && meta["size"] is Dictionary<string, object>)
            {
                var size = (Dictionary<string, object>)meta["size"];
                sheet.TexW = Int(size, "w");
                sheet.TexH = Int(size, "h");
            }

            var byName = new Dictionary<string, FrameInfo>(StringComparer.Ordinal);
            foreach (var kv in framesObj)
            {
                var fo = kv.Value as Dictionary<string, object>;
                if (fo == null) throw new InvalidDataException("Frame '" + kv.Key + "' is not an object");
                if (fo.ContainsKey("rotated") && fo["rotated"] is bool && (bool)fo["rotated"])
                    throw new InvalidDataException("Frame '" + kv.Key + "' is rotated; Unity sprite slicing has no rotation. Re-export without rotation.");
                var fr = Obj(fo, "frame");
                var src = Obj(fo, "sourceSize");
                var f = new FrameInfo
                {
                    Name = kv.Key,
                    X = Int(fr, "x"), Y = Int(fr, "y"), W = Int(fr, "w"), H = Int(fr, "h"),
                    SrcW = Int(src, "w"), SrcH = Int(src, "h"),
                    DurationMs = fo.ContainsKey("duration") ? Int(fo, "duration") : 0,
                    PivotX = 0.5f, PivotY = 0.5f,
                };
                if (fo.ContainsKey("spriteSourceSize"))
                {
                    var sss = Obj(fo, "spriteSourceSize");
                    f.SssX = Int(sss, "x");
                    f.SssY = Int(sss, "y");
                }
                if (fo.ContainsKey("pivot"))
                {
                    var pv = Obj(fo, "pivot");
                    f.PivotX = (float)Num(pv, "x");
                    f.PivotY = (float)Num(pv, "y");
                }
                byName[kv.Key] = f;
            }
            sheet.Frames.AddRange(byName.Values);
            sheet.Frames.Sort((a, c) => string.CompareOrdinal(a.Name, c.Name));

            if (root.ContainsKey("animations") && root["animations"] is Dictionary<string, object>
                && ((Dictionary<string, object>)root["animations"]).Count > 0)
            {
                var anims = (Dictionary<string, object>)root["animations"];
                var mainKey = anims.ContainsKey(jsonName) ? jsonName : null;
                if (mainKey == null) foreach (var kv in anims) { mainKey = kv.Key; break; }
                sheet.Clips.Add(ClipFrom(mainKey, jsonName, anims[mainKey], byName));
                foreach (var kv in anims)
                {
                    if (kv.Key == mainKey) continue;
                    // "jump_left" next to main "jump" becomes "<json-name>_left"; other keys keep their full name.
                    var suffix = kv.Key.StartsWith(mainKey + "_", StringComparison.Ordinal) ? kv.Key.Substring(mainKey.Length) : "_" + kv.Key;
                    sheet.Clips.Add(ClipFrom(kv.Key, jsonName + SafeFileName(suffix), kv.Value, byName));
                }
                var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (var c in sheet.Clips)
                    if (!seen.Add(c.FileName)) throw new InvalidDataException("Two animations would both be written to '" + c.FileName + ".anim'");
            }
            else
            {
                var all = new ClipInfo { FileName = jsonName };
                all.Frames.AddRange(sheet.Frames);
                sheet.Clips.Add(all);
            }
            return sheet;
        }

        static ClipInfo ClipFrom(string key, string fileName, object list, Dictionary<string, FrameInfo> byName)
        {
            var arr = list as List<object>;
            if (arr == null) throw new InvalidDataException("animations['" + key + "'] must be an array");
            var c = new ClipInfo { Key = key, FileName = fileName };
            foreach (var n in arr)
            {
                var name = n as string;
                if (name == null) throw new InvalidDataException("animations entries must be strings");
                FrameInfo f;
                if (!byName.TryGetValue(name, out f))
                    throw new InvalidDataException("animations['" + key + "'] references unknown frame '" + name + "'");
                c.Frames.Add(f);
            }
            if (c.Frames.Count == 0) throw new InvalidDataException("animations['" + key + "'] has no frames");
            return c;
        }

        static string SafeFileName(string s)
        {
            var sb = new StringBuilder(s.Length);
            var bad = Path.GetInvalidFileNameChars();
            foreach (var ch in s) sb.Append(Array.IndexOf(bad, ch) >= 0 ? '_' : ch);
            return sb.ToString();
        }

        static void Validate(SheetInfo s)
        {
            if (s.Frames.Count == 0) throw new InvalidDataException("No frames");
            if (s.Clips.Count == 0 || s.Order.Count == 0) throw new InvalidDataException("Animation has no frames");
            foreach (var f in s.Frames)
            {
                if (f.W <= 0 || f.H <= 0) throw new InvalidDataException("Frame '" + f.Name + "' has an empty rect");
                if (f.X < 0 || f.Y < 0 || f.X + f.W > s.TexW || f.Y + f.H > s.TexH)
                    throw new InvalidDataException("Frame '" + f.Name + "' lies outside the " + s.TexW + "x" + s.TexH + " texture");
            }
            foreach (var c in s.Clips)
                foreach (var f in c.Frames)
                    if (f.DurationMs <= 0) throw new InvalidDataException("Frame '" + f.Name + "' needs a positive duration");
        }

        static void ReadPngSize(string path, out int w, out int h)
        {
            var head = new byte[24];
            int read;
            using (var fs = File.OpenRead(path)) read = fs.Read(head, 0, 24);
            if (read < 24 || head[0] != 0x89 || head[1] != 0x50 || head[2] != 0x4E || head[3] != 0x47)
                throw new InvalidDataException("Not a PNG: " + path);
            w = (head[16] << 24) | (head[17] << 16) | (head[18] << 8) | head[19];
            h = (head[20] << 24) | (head[21] << 16) | (head[22] << 8) | head[23];
        }

        static Dictionary<string, object> Obj(Dictionary<string, object> d, string key)
        {
            object v;
            var o = d.TryGetValue(key, out v) ? v as Dictionary<string, object> : null;
            if (o == null) throw new InvalidDataException("Missing object '" + key + "'");
            return o;
        }

        static string Str(Dictionary<string, object> d, string key)
        {
            object v;
            var s = d.TryGetValue(key, out v) ? v as string : null;
            if (string.IsNullOrEmpty(s)) throw new InvalidDataException("Missing string '" + key + "'");
            return s;
        }

        static double Num(Dictionary<string, object> d, string key)
        {
            object v;
            if (!d.TryGetValue(key, out v) || !(v is double)) throw new InvalidDataException("Missing number '" + key + "'");
            return (double)v;
        }

        static int Int(Dictionary<string, object> d, string key)
        {
            var n = Num(d, key);
            if (n != Math.Floor(n)) throw new InvalidDataException("'" + key + "' must be an integer");
            return (int)n;
        }

        // ---- Minimal JSON parser: object -> Dictionary, array -> List, number -> double ----

        internal static class MiniJson
        {
            public static object Parse(string text)
            {
                var p = new Reader { S = text };
                p.Ws();
                var v = p.Value();
                p.Ws();
                if (p.I != text.Length) throw p.Fail("Trailing characters");
                return v;
            }

            sealed class Reader
            {
                public string S;
                public int I;

                public Exception Fail(string msg) { return new InvalidDataException("JSON: " + msg + " at offset " + I); }

                public void Ws()
                {
                    while (I < S.Length && (S[I] == ' ' || S[I] == '\t' || S[I] == '\n' || S[I] == '\r')) I++;
                }

                public object Value()
                {
                    if (I >= S.Length) throw Fail("Unexpected end");
                    var c = S[I];
                    if (c == '{') return ObjectValue();
                    if (c == '[') return ArrayValue();
                    if (c == '"') return StringValue();
                    if (Match("true")) return true;
                    if (Match("false")) return false;
                    if (Match("null")) return null;
                    return NumberValue();
                }

                bool Match(string lit)
                {
                    if (string.CompareOrdinal(S, I, lit, 0, lit.Length) != 0) return false;
                    I += lit.Length;
                    return true;
                }

                Dictionary<string, object> ObjectValue()
                {
                    var d = new Dictionary<string, object>(StringComparer.Ordinal);
                    I++;
                    Ws();
                    if (I < S.Length && S[I] == '}') { I++; return d; }
                    while (true)
                    {
                        Ws();
                        if (I >= S.Length || S[I] != '"') throw Fail("Expected string key");
                        var key = StringValue();
                        if (d.ContainsKey(key)) throw Fail("Duplicate key '" + key + "'");
                        Ws();
                        if (I >= S.Length || S[I] != ':') throw Fail("Expected ':'");
                        I++;
                        Ws();
                        d[key] = Value();
                        Ws();
                        if (I >= S.Length) throw Fail("Unterminated object");
                        if (S[I] == ',') { I++; continue; }
                        if (S[I] == '}') { I++; return d; }
                        throw Fail("Expected ',' or '}'");
                    }
                }

                List<object> ArrayValue()
                {
                    var l = new List<object>();
                    I++;
                    Ws();
                    if (I < S.Length && S[I] == ']') { I++; return l; }
                    while (true)
                    {
                        Ws();
                        l.Add(Value());
                        Ws();
                        if (I >= S.Length) throw Fail("Unterminated array");
                        if (S[I] == ',') { I++; continue; }
                        if (S[I] == ']') { I++; return l; }
                        throw Fail("Expected ',' or ']'");
                    }
                }

                string StringValue()
                {
                    var sb = new StringBuilder();
                    I++;
                    while (true)
                    {
                        if (I >= S.Length) throw Fail("Unterminated string");
                        var c = S[I++];
                        if (c == '"') return sb.ToString();
                        if (c != '\\') { sb.Append(c); continue; }
                        if (I >= S.Length) throw Fail("Bad escape");
                        var e = S[I++];
                        switch (e)
                        {
                            case '"': sb.Append('"'); break;
                            case '\\': sb.Append('\\'); break;
                            case '/': sb.Append('/'); break;
                            case 'b': sb.Append('\b'); break;
                            case 'f': sb.Append('\f'); break;
                            case 'n': sb.Append('\n'); break;
                            case 'r': sb.Append('\r'); break;
                            case 't': sb.Append('\t'); break;
                            case 'u':
                                if (I + 4 > S.Length) throw Fail("Bad \\u escape");
                                sb.Append((char)int.Parse(S.Substring(I, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture));
                                I += 4;
                                break;
                            default: throw Fail("Bad escape");
                        }
                    }
                }

                double NumberValue()
                {
                    var start = I;
                    while (I < S.Length && "+-0123456789.eE".IndexOf(S[I]) >= 0) I++;
                    if (I == start) throw Fail("Unexpected character '" + S[I] + "'");
                    double n;
                    if (!double.TryParse(S.Substring(start, I - start), NumberStyles.Float, CultureInfo.InvariantCulture, out n))
                        throw Fail("Bad number");
                    return n;
                }
            }
        }
    }
}
