"""13 MFCC rows of a 16 kHz sound at 10 ms steps, the numbers SyncNet's sound network was trained on: the same arithmetic
as python_speech_features.mfcc with its defaults (winlen 0.025, winstep 0.01, 26 filters, nfft 512, pre-emphasis 0.97,
lifter 22, the first coefficient replaced by the log frame energy), written in numpy and scipy so nothing extra is
installed. The sound's samples keep their 16-bit scale (the log of the energy depends on it). test_lip_sync.py checks it
against python_speech_features when that package is at hand."""
import math

import numpy as np
from scipy.fftpack import dct


def _mel(hz):
    return 2595.0 * np.log10(1.0 + hz / 700.0)


def _hz(mel):
    return 700.0 * (10 ** (mel / 2595.0) - 1.0)


def filterbanks(nfilt=26, nfft=512, rate=16000, low=0.0, high=None):
    high = high or rate / 2
    points = np.linspace(_mel(low), _mel(high), nfilt + 2)
    bins = np.floor((nfft + 1) * _hz(points) / rate)
    bank = np.zeros([nfilt, nfft // 2 + 1])
    for j in range(nfilt):
        for i in range(int(bins[j]), int(bins[j + 1])):
            bank[j, i] = (i - bins[j]) / (bins[j + 1] - bins[j])
        for i in range(int(bins[j + 1]), int(bins[j + 2])):
            bank[j, i] = (bins[j + 2] - i) / (bins[j + 2] - bins[j + 1])
    return bank


def mfcc(samples, rate=16000, winlen=0.025, winstep=0.01, numcep=13, nfilt=26, nfft=512, preemph=0.97, lifter=22):
    """(frames, numcep) from int16-scale samples."""
    samples = np.asarray(samples, dtype=np.float64)
    samples = np.append(samples[0], samples[1:] - preemph * samples[:-1])
    length, step = int(round(winlen * rate)), int(round(winstep * rate))
    count = 1 if len(samples) <= length else 1 + int(math.ceil((1.0 * len(samples) - length) / step))
    padded = np.concatenate((samples, np.zeros((count - 1) * step + length - len(samples))))
    index = np.tile(np.arange(0, length), (count, 1)) + np.tile(np.arange(0, count * step, step), (length, 1)).T
    frames = padded[index.astype(np.int32)]
    power = 1.0 / nfft * np.square(np.absolute(np.fft.rfft(frames, nfft)))
    energy = np.sum(power, 1)
    energy = np.where(energy == 0, np.finfo(float).eps, energy)
    feat = np.dot(power, filterbanks(nfilt, nfft, rate).T)
    feat = np.where(feat == 0, np.finfo(float).eps, feat)
    cep = dct(np.log(feat), type=2, axis=1, norm='ortho')[:, :numcep]
    n = np.arange(cep.shape[1])
    cep = (1 + (lifter / 2.0) * np.sin(np.pi * n / lifter)) * cep
    cep[:, 0] = np.log(energy)
    return cep
