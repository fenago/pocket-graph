"""Step 2: train the graph neural network and write the file the phone loads.

  python training/train.py [--epochs 30] [--device cpu|cuda|mps]

Reads training/data/data.json (make-data.ts). Writes training/out/model.pgw and model.ref.json, the answers PyTorch
gives for the test graphs, which check.ts compares with the phone's own code.

The model mirrors src/learn/gnn.ts: change one and you must change the other. check.ts fails if they drift apart.
"""
import argparse
import hashlib
import json
import pathlib
import struct

import numpy as np
import torch
from torch import nn
from torch.nn import functional as F

HERE = pathlib.Path(__file__).parent
TARGET = 0.9  # show a suggestion only where at least 9 in 10 were right on the check set
MIN_SHOWN = 20  # and only if at least this many would be shown


class Layer(nn.Module):
    def __init__(self, d, bases, rels):
        super().__init__()
        self.coef = nn.Parameter(torch.randn(rels, bases) / bases**0.5)
        self.basis = nn.Parameter(torch.stack([nn.init.xavier_uniform_(torch.empty(d, d)) for _ in range(bases)]))
        self.self_w = nn.Linear(d, d)
        self.norm = nn.LayerNorm(d)

    def forward(self, h, src, dst, rel, deg_inv):
        out = self.self_w(h)
        for b in range(self.basis.shape[0]):
            m = torch.zeros_like(h).index_add_(0, dst, (self.coef[rel, b] * deg_inv)[:, None] * h[src])
            out = out + m @ self.basis[b]
        return self.norm(h + F.relu(out))


class GNN(nn.Module):
    def __init__(self, header):
        super().__init__()
        v, d = header["vocab"], header["cfg"]["d"]
        self.n_rel = v["n_rel"]
        links, lf, sf = len(v["link_rels"]), len(header["features"]["link_pair"]), len(header["features"]["same_pair"])
        self.kind = nn.Embedding(len(v["kinds"]) + 1, 16)
        # Name vectors (from an embedding model) go through vproj. The example has none, so those 64 inputs are zero.
        self.vproj = nn.Parameter(torch.randn(1, v["vec_dim"], 64) * 0.01)
        self.inp = nn.Linear(16 + len(header["features"]["node"]) + 64, d)
        self.layers = nn.ModuleList(Layer(d, header["cfg"]["bases"], 2 * self.n_rel) for _ in range(header["cfg"]["layers"]))
        self.link_diag = nn.Parameter(torch.randn(links, d) * 0.1)
        self.link_bias = nn.Parameter(torch.zeros(links))
        self.link_mlp = nn.Sequential(nn.Linear(lf + links, 32), nn.ReLU(), nn.Linear(32, 1))
        self.same_mlp = nn.Sequential(nn.Linear(2 * d + sf, 64), nn.ReLU(), nn.Linear(64, 1))
        self.links = links

    def forward(self, g):
        h = self.inp(torch.cat([self.kind(g["kind"]), g["feat"], g["feat"].new_zeros(len(g["feat"]), 64)], 1))
        src, dst = torch.cat([g["src"], g["dst"]]), torch.cat([g["dst"], g["src"]])  # every link works both ways
        rel = torch.cat([g["rel"], g["rel"] + self.n_rel])
        slot = dst * 2 * self.n_rel + rel
        deg_inv = 1.0 / torch.bincount(slot, minlength=len(h) * 2 * self.n_rel)[slot].clamp(min=1).to(h.dtype)
        for layer in self.layers:
            h = layer(h, src, dst, rel, deg_inv)
        a, b, r, f = g["link"]
        link = (h[a] * self.link_diag[r] * h[b]).sum(1) + self.link_bias[r] + self.link_mlp(torch.cat([f, F.one_hot(r, self.links).to(f.dtype)], 1))[:, 0]
        a, b, _, f = g["same"]
        same = self.same_mlp(torch.cat([(h[a] - h[b]).abs(), h[a] * h[b], f], 1))[:, 0]
        return {"link": link, "same": same}


def join(graphs, dev):
    """Many small graphs as one big one."""
    off = np.cumsum([0] + [g["n"] for g in graphs])[:-1]
    ids = lambda xs: torch.tensor(xs, dtype=torch.long, device=dev)
    g = {"kind": ids([k for x in graphs for k in x["kind"]]), "rel": ids([k for x in graphs for k in x["rel"]])}
    g["feat"] = torch.tensor([v for x in graphs for v in x["feat"]], dtype=torch.float32, device=dev).view(len(g["kind"]), -1)
    for k in ("src", "dst"):
        g[k] = ids([v + int(o) for x, o in zip(graphs, off) for v in x[k]])
    for head in ("link", "same"):
        ps = [(p, int(o)) for x, o in zip(graphs, off) for p in x[head]]
        width = len(next(p for x in ALL for p in x[head])["f"])
        g[head] = (ids([p["a"] + o for p, o in ps]), ids([p["b"] + o for p, o in ps]), ids([p["r"] for p, _ in ps]),
                   torch.tensor([p["f"] for p, _ in ps], dtype=torch.float32, device=dev).view(len(ps), width))
        g[head + "_y"] = torch.tensor([float(p["y"]) for p, _ in ps], device=dev)
        g[head + "_rule"] = np.array([p["rule"] for p, _ in ps])
    return g


def average_precision(y, s):
    """1.0 = every true pair ranked above every false one. Ties get the average order (made fair by a fixed shuffle)."""
    y, s = np.asarray(y), np.asarray(s)
    mix = np.random.default_rng(0).permutation(len(y))
    order = mix[np.argsort(-s[mix], kind="stable")]
    hits = np.cumsum(y[order])
    return float((hits / np.arange(1, len(y) + 1) * y[order]).sum() / max(1, y.sum()))


def threshold(y, p):
    """The lowest score at which at least TARGET of what is shown is right. None: never show."""
    order = np.argsort(-p)
    right = np.cumsum(y[order]) / np.arange(1, len(y) + 1)
    good = [i for i in range(MIN_SHOWN - 1, len(y)) if right[i] >= TARGET]
    return float(p[order][good[-1]]) if good else None


def write_pgw(path, header, state):
    tensors, parts, at = [], [], 0
    for name, t in state.items():
        a = t.detach().cpu().numpy().astype("<f2")
        tensors.append({"name": name, "shape": list(a.shape), "offset": at, "n": int(a.size)})
        parts.append(a.tobytes())
        at += a.size
    payload = b"".join(parts)
    head = json.dumps({**header, "tensors": tensors, "payload_sha256": hashlib.sha256(payload).hexdigest()}).encode()
    head += b" " * (-(8 + len(head)) % 8)
    path.write_bytes(b"PGW1" + struct.pack("<I", len(head)) + head + payload)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--epochs", type=int, default=30)
    ap.add_argument("--batch", type=int, default=32)
    ap.add_argument("--lr", type=float, default=3e-3)
    ap.add_argument("--device", default="cuda" if torch.cuda.is_available() else "cpu")
    args = ap.parse_args()
    torch.manual_seed(0)
    rng = np.random.default_rng(0)
    data = json.loads((HERE / "data/data.json").read_text())
    header = data["header"]
    ALL = data["train"] + data["check"] + data["test"]
    model = GNN(header).to(args.device)
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=1e-4)
    plan = torch.optim.lr_scheduler.CosineAnnealingLR(opt, args.epochs)
    check = join(data["check"], args.device)
    best, kept = -1.0, None
    print(f"{sum(p.numel() for p in model.parameters()):,} numbers in the model, training on {args.device}")
    for epoch in range(1, args.epochs + 1):
        model.train()
        order, total = rng.permutation(len(data["train"])), 0.0
        for i in range(0, len(order), args.batch):
            g = join([data["train"][j] for j in order[i : i + args.batch]], args.device)
            out = model(g)
            loss = sum(F.binary_cross_entropy_with_logits(out[h], g[h + "_y"]) for h in out if len(out[h]))
            opt.zero_grad()
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            opt.step()
            total += loss.item()
        plan.step()
        model.eval()
        with torch.no_grad():
            ap_ = {h: average_precision(check[h + "_y"].cpu(), s.cpu()) for h, s in model(check).items()}
        if sum(ap_.values()) > best:
            best, kept = sum(ap_.values()), {k: v.detach().clone() for k, v in model.state_dict().items()}
        if epoch == 1 or epoch % 5 == 0 or epoch == args.epochs:
            print(f"epoch {epoch:3}  loss {total:7.2f}  check: links {ap_['link']:.3f}, same {ap_['same']:.3f}")

    # Judge the model as it ships: rounded to half precision, the best epoch on the check set.
    model.load_state_dict({k: v.half().float() for k, v in kept.items()})
    model.eval()
    test = join(data["test"], args.device)
    with torch.no_grad():
        on_check = {h: torch.sigmoid(s).cpu().numpy() for h, s in model(check).items()}
        on_test = {h: torch.sigmoid(s).cpu().numpy() for h, s in model(test).items()}
    th, report = {}, {}
    print("\nFinal test (1.000 is perfect)        plain rule   model")
    for h, name in (("link", "Finding the link"), ("same", "Spotting the same thing")):
        y, yc = test[h + "_y"].cpu().numpy(), check[h + "_y"].cpu().numpy()
        rule, mine = average_precision(y, test[h + "_rule"]), average_precision(y, on_test[h])
        beats = average_precision(yc, on_check[h]) > average_precision(yc, check[h + "_rule"])
        th[h] = threshold(yc, on_check[h]) if beats else None  # a model that does not beat the rule stays off
        shown = on_test[h] >= th[h] if th[h] is not None else np.zeros(len(y), bool)
        report[h] = {"rule": rule, "model": mine, "shown": int(shown.sum()), "right": int(y[shown].sum()), "true": int(y.sum())}
        print(f"  {name:<34} {rule:.3f}        {mine:.3f}   " + (f"shows {report[h]['shown']}, {report[h]['right']} right, of {report[h]['true']} true" if th[h] is not None else "OFF: did not beat the rule or reach 9 in 10"))
    header["thresholds"] = {"link": {r: th["link"] for r in header["vocab"]["link_rels"]}, "same": th["same"], "odd": None}
    header["heads_trained"] = {"link": True, "same": True, "odd": False, "rerank": False}
    header["report"] = report
    out = HERE / "out"
    out.mkdir(exist_ok=True)
    write_pgw(out / "model.pgw", header, model.state_dict())
    (out / "model.ref.json").write_text(json.dumps({h: [float(v) for v in p] for h, p in on_test.items()}))
    print(f"\nWrote {out / 'model.pgw'} ({(out / 'model.pgw').stat().st_size / 1024:.0f} KB). Next: bun training/check.ts")
