# Training the graph model on a rented GPU (Lambda)

> Start with [playbook.md](playbook.md): the whole process for a new use case, from framing tasks to tuning after launch.

How to train a `@pocket-graph/learn` model when your own computer doesn't have the disk or the power.
Prices and steps were checked on **December 15, 2026** against lambda.com/pricing and docs.lambda.com.
Prices change: look again before you start.

## What you need, and why this machine

The model itself is tiny (under 0.5 MB). Training it doesn't need a big GPU. What the job needs is:

- **Disk.** A synthetic population generator writes a lot of raw files before they are shrunk into graph
  shards. Plan on roughly 200 GB of raw files per million synthetic people, and about 13 GB of shards.
- **CPUs.** Making the synthetic people and converting them into graphs runs on CPUs, in parallel.
- **One modest GPU** for the training run.

**Recommended: Lambda's 1x NVIDIA A10 instance.**

| Plan | GPU memory | vCPUs | RAM | Local SSD | Price per hour |
|---|---|---|---|---|---|
| **1x A10 (recommended)** | 24 GB | 30 | 226 GiB | 1.3 TiB | **$1.29** |
| 1x Quadro RTX 6000 (cheaper, fewer CPUs) | 24 GB | 14 | 46 GiB | 512 GiB | $0.69 |
| 1x A6000 | 48 GB | 14 | 100 GiB | 512 GiB | $1.09 |
| 1x A100 PCIe (if training is ever the bottleneck) | 40 GB | 30 | 225 GiB | 512 GiB | $1.99 |
| 1x H100 PCIe (not needed for this model) | 80 GB | 26 | 225 GiB | 1 TiB | $3.79 |

Plus sales tax. Instances are billed **by the minute**, from when the instance passes its health checks
until you **terminate** it, whether or not it's doing anything. Invoices are weekly.

**Filesystems** (optional persistent storage) are billed per GiB used per month, in one-hour steps, and keep
billing until you delete them, even when no instance is attached. Lambda shows the rate when you create one
(its docs use $0.20 per GiB per month as an example). No charge for data in or out.

### Expected cost (one million synthetic people)

| Step | Rough time on 1x A10 |
|---|---|
| Generate the population | 2–4 hours |
| Convert to graph shards and labels | 3–6 hours |
| Train and evaluate | 2–6 hours |
| **Total** | **about 10–20 hours, roughly $15–30** |

These are estimates from a 10,000-person pilot on a laptop. Measure the first million before you scale up.
Each further million costs about the same again.

## Rules before you start

- **Synthetic or properly licensed data only.** Never upload any real person's data to the rented machine.
- **The local disk is deleted when you terminate the instance.** Copy results back first (step 9).
- **Never put your API keys, private keys or app secrets on the machine.** It only needs your public SSH key.
- **Terminate when done.** A forgotten A10 costs about $31 a day.

## Step by step

### 1. Create a Lambda account (you, about 5 minutes)

1. Go to https://cloud.lambda.com and sign up.
2. Add a payment method under **Settings → Billing**. Only you should do this.

### 2. Make an SSH key on your computer

If you don't have one already:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/lambda_ed25519 -C "lambda-training"
```

```bash
cat ~/.ssh/lambda_ed25519.pub
```

The second command prints your **public** key (one line starting `ssh-ed25519`). Never share the file without
`.pub`.

### 3. Add the public key to Lambda

Open https://cloud.lambda.com/ssh-keys (or **SSH keys** in the console's left menu), click **Add SSH key**, type a
name in **Name**, paste the one line from step 2 into **SSH public key**, and click **Add SSH key**. Don't use
"Generate a new SSH key" if you already made one in step 2. You can also add the key in the last step of the
launch wizard.

### 4. (Optional) Create a filesystem to keep data between runs

Only if you will run more than once and want to keep shards without re-making them. In the console:
**Storage → Create filesystem**, pick a name and a region. It must be in the same region as the instance, and
**it can only be attached when the instance is launched**, not later. If you skip this, copy everything you
need back to your computer before terminating.

### 5. Launch the instance

1. Console → **Instances → Launch instance**.
2. Instance type: **1x A10 (24 GB)**. If none are free in one region, try another; type availability varies.
3. Region: the closest one with an A10 free (any US region is fine).
4. Image: the default **Lambda Stack** (Ubuntu with CUDA, PyTorch and Python already installed).
5. Filesystem: attach the one from step 4, or choose none.
6. SSH key: the one from step 3.
7. Launch. When the status is **Running**, copy the instance's **IP address**.

### 6. Connect

```bash
ssh -i ~/.ssh/lambda_ed25519 ubuntu@<INSTANCE_IP>
```

Only port 22 is open by default. Leave it that way.

### 7. Set up the machine

On the instance:

```bash
sudo apt-get update && sudo apt-get install -y openjdk-17-jdk-headless zstd unzip
```

```bash
curl -fsSL https://bun.sh/install | bash && source ~/.bashrc
```

```bash
nvidia-smi && df -h && nproc
```

The last command should show the A10, about 1.3 TB of disk and 30 CPUs. Then copy your project's training code
to the machine (only the code: no data, no keys), for example with `rsync` from your computer:

```bash
rsync -av --exclude node_modules --exclude .git --exclude '.secrets*' --exclude '.env*' ./ ubuntu@<INSTANCE_IP>:~/app/
```

### 8. Run the pipeline

Use `tmux` so the run keeps going if your connection drops (`tmux new -s train`; reattach later with
`tmux attach -t train`). Then, in order:

1. **Generate** the synthetic population in batches (for example 50,000 people per batch), each batch into its
   own folder on the local SSD.
2. **Convert** each batch to graph shards and labels with your app's own derive code, then **delete that
   batch's raw files** before starting the next. This keeps disk use flat.
3. **Train** on the shards, then **evaluate** on held-out people the model never saw.
4. **Export** the model file (`*.pgw`) and its report.

See `learn.md` for what each step does and the checks a model must pass before it ships.

### 9. Copy results back

From your computer:

```bash
rsync -av ubuntu@<INSTANCE_IP>:~/app/training/out/ ./training/out/
```

The model file is under 1 MB. Shards are about 13 GB per million people: copy them only if you have room,
or keep them on the Lambda filesystem from step 4.

### 10. Terminate

Console → **Instances** → tick its checkbox → **Terminate**, type **erase data on instance** to confirm, then
**Terminate instances**. Billing stops at that moment. Never "shut down" from inside the machine (`sudo shutdown`):
that leaves it in Alert status and **billing continues**. The instance's local disk is
erased. If you made a filesystem and don't need it, delete it too (**Storage → Delete**), or it keeps billing.

## Checklist

- [ ] Only synthetic or licensed data went to the machine.
- [ ] No keys or secrets were copied (only the public SSH key was added).
- [ ] The model and report are copied back.
- [ ] The instance is terminated.
- [ ] Any filesystem you don't need is deleted.
