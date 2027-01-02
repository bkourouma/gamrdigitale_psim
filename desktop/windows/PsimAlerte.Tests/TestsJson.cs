using PsimAlerte.Core;

namespace PsimAlerte.Tests;

internal static class TestsJson
{
    private static Alarm Une(string champs) => PsimJson.ParseSnapshot($$"""{"alarms":[{{{champs}}}]}""").Alarms[0];

    public static void Declarer(Banc b)
    {
        b.Groupe("JSON");

        b.Test("cas nominal, champs inconnus ignorés", () =>
        {
            var s = PsimJson.ParseSnapshot("""
                {"serverTime":1800000000123,"neuf":{"a":[1]},
                 "alarms":[{"id":12,"severity":"warning","title":"Fumée","zone":"Salon","floor":"Rez","category":"fire",
                            "openedAt":1800000000000,"status":"open","ackedAt":null,"ackedBy":null,"ring":true,"x":1}],
                 "test":{"id":"t1","sentAt":1800000000001}}
                """);
            Verif.Egal(1_800_000_000_123, s.ServerTime);
            Verif.Egal(
                new Alarm("12", "warning", "Fumée", "Salon", "Rez", "fire", 1_800_000_000_000, "open", null, null, true),
                s.Alarms[0]);
            Verif.Egal("12@1800000000000", s.Alarms[0].Key);
            Verif.Egal(new TestSignal("t1", 1_800_000_000_001), s.Test);
        });

        b.Test("alarme acquittée", () =>
        {
            var a = Une("""
                "id":"a","status":"acknowledged","ackedAt":5,"ackedBy":"Awa","ring":false
                """);
            Verif.Egal(5L, a.AckedAt);
            Verif.Egal("Awa", a.AckedBy);
            Verif.Faux(a.Ring);
        });

        b.Test("types variés : nombres et null acceptés", () =>
        {
            var a = Une("""
                "id":"x-1","title":7,"zone":3,"floor":null,"category":{"o":1},"openedAt":"42","ackedAt":1.5e3,"ackedBy":9
                """);
            Verif.Egal("7", a.Title);
            Verif.Egal("3", a.Zone);
            Verif.Egal("", a.Floor);
            Verif.Egal("", a.Category);
            Verif.Egal(42L, a.OpenedAt);
            Verif.Egal(1500L, a.AckedAt);
            Verif.Egal("9", a.AckedBy);
        });

        b.Test("champs absents : l'alarme penche du côté bruyant", () =>
        {
            var a = Une("\"id\":1");
            Verif.Vrai(a.Ring, "doit sonner");
            Verif.Egal("open", a.Status);
            Verif.Egal("critical", a.Severity);
            Verif.Egal(0L, a.OpenedAt);
            Verif.Egal("", a.Title);
        });

        b.Test("ring absent ou non booléen : déduit du statut", () =>
        {
            Verif.Faux(Une("\"id\":1,\"status\":\"acknowledged\"").Ring);
            Verif.Vrai(Une("\"id\":1,\"status\":\"open\",\"ring\":\"false\"").Ring);
            Verif.Vrai(Une("\"id\":1,\"status\":\"inconnu\"").Ring);
            Verif.Egal("acknowledged", Une("\"id\":1,\"ring\":false").Status);
        });

        b.Test("gravité inconnue traitée comme critique", () =>
            Verif.Egal("critical", Une("\"id\":1,\"severity\":\"apocalypse\"").Severity));

        b.Test("nombres démesurés sans plantage", () =>
            Verif.Egal(0L, Une("\"id\":1,\"openedAt\":1e400").OpenedAt));

        b.Test("libellé coupé au milieu d'un caractère : l'alarme reste lue", () =>
        {
            var a = Une("\"id\":1,\"title\":\"Feu \\uD83D\"");
            Verif.Egal("\uFFFD", a.Title);
            Verif.Vrai(a.Ring);
        });

        b.Test("BOM toléré, liste vide acceptée", () =>
        {
            var s = PsimJson.ParseSnapshot("\uFEFF{\"alarms\":[],\"test\":null}");
            Verif.Egal(0, s.Alarms.Count);
            Verif.Egal(null, s.Test);
        });

        b.Test("essai mal formé ignoré sans perdre les alarmes", () =>
        {
            var s = PsimJson.ParseSnapshot("""{"alarms":[{"id":1}],"test":{"sentAt":3}}""");
            Verif.Egal(null, s.Test);
            Verif.Egal(1, s.Alarms.Count);
        });

        foreach (var (nom, json) in new (string, string)[]
        {
            ("vide", ""),
            ("page HTML", "<html></html>"),
            ("tronqué", "{\"alarms\":[{\"id\":1}"),
            ("racine tableau", "[]"),
            ("alarms absent", "{}"),
            ("alarms null", "{\"alarms\":null}"),
            ("alarme non objet", "{\"alarms\":[1]}"),
            ("alarme sans id", "{\"alarms\":[{\"id\":1},{\"title\":\"x\"}]}"),
            ("id null", "{\"alarms\":[{\"id\":null}]}"),
            ("id vide", "{\"alarms\":[{\"id\":\"  \"}]}"),
            ("id objet", "{\"alarms\":[{\"id\":{}}]}"),
            ("id mal formé", "{\"alarms\":[{\"id\":\"\\uD800\"}]}"),
            ("imbrication excessive", "{\"alarms\":" + new string('[', 500) + new string(']', 500) + "}"),
        })
        {
            b.Test("illisible : " + nom, () => Verif.Leve<FormatException>(() => PsimJson.ParseSnapshot(json)));
        }

        b.Test("appairage", () =>
        {
            var p = PsimJson.ParsePair("""{"deviceKey":"pad_1_abc","deviceId":4,"label":"PC","siteName":"Site","z":0}""");
            Verif.Egal(new PairResult("pad_1_abc", "4", "PC", "Site"), p);
            Verif.Faux(p.ToString().Contains("pad_1_abc"), "la clé ne doit pas passer dans les journaux");
        });

        b.Test("appairage : clé absente ou mal formée", () =>
        {
            Verif.Leve<FormatException>(() => PsimJson.ParsePair("""{"deviceId":"1"}"""));
            Verif.Leve<FormatException>(() => PsimJson.ParsePair("""{"deviceKey":"a\r\nb","deviceId":"1"}"""));
            Verif.Leve<FormatException>(() => PsimJson.ParsePair("""{"deviceKey":5,"deviceId":"1"}"""));
            Verif.Leve<FormatException>(() => PsimJson.ParsePair("""{"deviceKey":"pad_1_abc"}"""));
        });

        b.Test("appareil (me)", () =>
        {
            Verif.Egal(new DeviceInfo("d", "PC", 2, "S"),
                PsimJson.ParseMe("""{"deviceId":"d","label":"PC","level":2,"siteName":"S","push":null}"""));
            Verif.Egal(new DeviceInfo("d", "", 0, ""), PsimJson.ParseMe("""{"deviceId":"d","push":{"a":1}}"""));
            Verif.Leve<FormatException>(() => PsimJson.ParseMe("{}"));
        });

        b.Test("message d'erreur", () =>
        {
            Verif.Egal("Code expiré", PsimJson.ParseError("""{"error":"Code expiré"}"""));
            Verif.Egal("a b", PsimJson.ParseError("""{"error":"a\nb"}"""));
            Verif.Egal(301, PsimJson.ParseError($$"""{"error":"{{new string('x', 5000)}}"}""")!.Length);
            foreach (var json in new[] { "", "<html>", "[]", "{}", "{\"error\":5}", "{\"error\":\" \"}", "{\"error\":\"\\uD800\"}" })
            {
                Verif.Egal(null, PsimJson.ParseError(json), json);
            }
        });
    }
}
